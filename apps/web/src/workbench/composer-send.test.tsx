// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Composer, type ComposerActions } from './Composer'
import { PreAdmissionSendError } from './tui-send'
import { RpcRejectedError } from '../transport/host-connection'

/**
 * UAT2 composer send UX (all lanes):
 *  - text clears IMMEDIATELY when send starts (before any ack);
 *  - draft restores ONLY on definite pre-admission failure, and never clobbers text
 *    typed while the send was in flight;
 *  - DEFINITE errors render BELOW the composer shell as one dismissible line;
 *    success/pending/ambiguous outcomes render nothing at all (UAT3).
 */

afterEach(cleanup)

const baseActions = {
  onSend: vi.fn(async () => undefined),
  onAbort: vi.fn(async () => ({ aborted: true, wasRunning: true, stopped: true })),
  onDequeue: vi.fn(async () => [] as string[]),
  onFileSearch: vi.fn(async () => [] as { path: string }[]),
  onAttach: vi.fn(async () => ({ path: 'attachments/f.txt', name: 'f.txt', size: 1 })),
}

function renderComposer(actions: ComposerActions) {
  render(
    <Composer
      sessionKey="proj/s1.jsonl"
      running={false}
      queue={{ steering: [], followUp: [] }}
      commands={[]}
      context={null}
      usage={null}
      model={null}
      thinking={null}
      thinkingLevels={[]}
      models={[]}
      onSetModel={vi.fn()}
      onSetThinking={vi.fn()}
      actions={actions}
    />,
  )
  return screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
}

describe('UAT2 composer clear/restore/dismiss', () => {
  it('clears the text immediately at send start, before the ack resolves', async () => {
    let release!: () => void
    const actions = {
      ...baseActions,
      onSend: vi.fn(() => new Promise<undefined>((r) => { release = () => r(undefined) })),
    }
    const input = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'going out' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    // The ack is still pending — the editor must already be empty.
    expect(actions.onSend).toHaveBeenCalledTimes(1)
    expect(input.value).toBe('')
    release()
    await waitFor(() => expect(input.value).toBe(''))
  })

  it('definite pre-admission failure restores the draft only when the editor is still empty', async () => {
    let rejectSend!: (e: unknown) => void
    const actions = {
      ...baseActions,
      onSend: vi.fn(() => new Promise<never>((_, rej) => { rejectSend = rej })),
    }
    const input = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'original draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    expect(input.value).toBe('')
    // User starts typing the NEXT message while the send is in flight.
    fireEvent.change(input, { target: { value: 'next message' } })
    rejectSend(new RpcRejectedError({ code: 'busy', message: 'running', retryable: false }, 'turn.send'))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('TUI đang bận'))
    // Restore must not clobber the newer typing.
    expect(input.value).toBe('next message')

    // Error line is dismissible.
    fireEvent.click(screen.getByRole('button', { name: 'Đóng' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('definite failure with an untouched editor restores the original draft', async () => {
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => {
        throw new RpcRejectedError({ code: 'busy', message: 'running', retryable: false }, 'turn.send')
      }),
    }
    const input = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(input.value).toBe('keep me')
  })

  it('in-flight send is silent at 5s and 60s — no awaiting/unverified line ever (UAT3)', async () => {
    vi.useFakeTimers()
    try {
      const actions = {
        ...baseActions,
        onSend: vi.fn(async () => new Promise<never>(() => {})),
      }
      const input = renderComposer(actions)
      fireEvent.change(input, { target: { value: 'slow one' } })
      fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
      expect(input.value).toBe('')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(document.body.textContent).not.toContain('Chờ host/TUI xác nhận')
      expect(document.querySelector('.composer-status')).toBeNull()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(document.body.textContent).not.toContain('Chờ host/TUI xác nhận')
      expect(document.body.textContent).not.toContain('Chưa xác minh được — tin có thể đã tới TUI')
      expect(document.querySelector('.composer-status')).toBeNull()
      expect(input.value).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })

  it('pre-admission failure (timeout before turn.send) restores the draft and never claims ambiguity', async () => {
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => {
        throw new PreAdmissionSendError('project.list', 'project.list timed out')
      }),
    }
    const input = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'not sent yet' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Chưa gửi được tới host'))
    expect(screen.getByRole('alert').textContent).not.toContain('chưa xác minh được tin đã tới')
    expect(input.value).toBe('not sent yet')
  })

  it('status line lives out of flow inside the composer stack (DOM + CSS contract; jsdom cannot measure geometry)', async () => {
    // Geometry-honest note: jsdom has no layout, so bounding-box stability (shell must not
    // move when the status appears) cannot be proven here — the parent measures it in a
    // real browser at desktop + 375px. This test pins only the structural contract that
    // makes the shell immovable: status is absolutely positioned inside a relatively
    // positioned stack wrapper, after the shell in DOM order.
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => {
        throw new RpcRejectedError({ code: 'busy', message: 'running', retryable: false }, 'turn.send')
      }),
    }
    renderComposer(actions)
    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'status slot' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    const stack = document.querySelector('.composer-stack') as HTMLElement
    const shell = document.querySelector('.composer-shell') as HTMLElement
    const status = document.querySelector('.composer-status') as HTMLElement
    expect(stack).toBeTruthy()
    expect(stack.contains(shell)).toBe(true)
    expect(stack.contains(status)).toBe(true)
    expect(shell.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles.css'), 'utf8')
    expect(css).toMatch(/\.composer-stack\s*\{[^}]*position:\s*relative/)
    expect(css).toMatch(/\.composer-status\s*\{[^}]*position:\s*absolute/)
    expect(css).toMatch(/\.composer-status\s*\{[^}]*top:\s*calc\(100% \+ 8px\)/)
  })

  it('draft identity change on the same instance blocks stale restore/error from the previous draft send', async () => {
    // Defence-in-depth beyond the parent's React keying: if the same Composer
    // instance ever survives an identity switch, a late completion from the old
    // draft must not restore its text or error into the new draft.
    let rejectSend!: (e: unknown) => void
    const actions = {
      ...baseActions,
      onSend: vi.fn(() => new Promise<never>((_, rej) => { rejectSend = rej })),
    }
    const renderWithIdentity = (draftIdentity: string) => (
      <Composer
        sessionKey=""
        draftIdentity={draftIdentity}
        running={false}
        queue={{ steering: [], followUp: [] }}
        commands={[]}
        context={null}
        usage={null}
        model={null}
        thinking={null}
        thinkingLevels={[]}
        models={[]}
        onSetModel={vi.fn()}
        onSetThinking={vi.fn()}
        actions={actions}
      />
    )
    const { rerender } = render(renderWithIdentity('draft-a'))
    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'draft A words' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    expect(actions.onSend).toHaveBeenCalledTimes(1)
    expect(input.value).toBe('')

    // Identity switches to a fresh draft on the SAME instance; user types into B.
    rerender(renderWithIdentity('draft-b'))
    fireEvent.change(input, { target: { value: 'draft B words' } })

    rejectSend(new RpcRejectedError({ code: 'busy', message: 'running', retryable: false }, 'turn.send'))
    await new Promise((r) => setTimeout(r, 50))
    expect(input.value).toBe('draft B words')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('long status: height capped with internal scroll, dismiss lives in the sticky header row', async () => {
    // jsdom cannot measure geometry (parent browser bbox still owed): this pins the
    // structural/CSS contract — capped scrollable status, sticky header carrying the
    // single Đóng control, absolute-below-shell geometry, and (UAT4) NO permanent
    // reserve: the 56px band exists only while the status is present (:has rule).
    const longError = Array.from({ length: 20 }, (_, i) => `dòng lỗi ${i + 1} với nội dung rất dài bị cắt ở cuối`).join('\n')
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => { throw new Error(longError) }),
    }
    renderComposer(actions)
    const input = screen.getByLabelText('Tin nhắn') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'status dài' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())

    const status = document.querySelector('.composer-status') as HTMLElement
    const head = document.querySelector('.composer-status-head') as HTMLElement
    const body = document.querySelector('.composer-status-body') as HTMLElement
    expect(status).toBeTruthy()
    expect(head).toBeTruthy()
    expect(body).toBeTruthy()
    expect(status.contains(head)).toBe(true)
    expect(status.contains(body)).toBe(true)
    // The dismiss control lives in the sticky header, not at the end of a notice
    // paragraph (where a long multi-line error would push it out of view/clip it).
    const dismiss = head.querySelector('button') as HTMLButtonElement
    expect(dismiss.textContent).toBe('Đóng')
    expect(body.querySelector('button')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('dòng lỗi 20')

    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles.css'), 'utf8')
    expect(css).toMatch(/\.composer-status\s*\{[^}]*position:\s*absolute/)
    expect(css).toMatch(/\.composer-status\s*\{[^}]*top:\s*calc\(100% \+ 8px\)/)
    expect(css).toMatch(/\.composer-status\s*\{[^}]*max-height:\s*min\(40vh,\s*160px\)/)
    expect(css).toMatch(/\.composer-status\s*\{[^}]*overflow-y:\s*auto/)
    expect(css).toMatch(/\.composer-status-head\s*\{[^}]*position:\s*sticky[^}]*top:\s*0/)
    // UAT4: no permanent 56px reserve — the base composer padding ends at the safe-area
    // flush bottom on desktop and mobile; only the :has(.composer-status) state adds the
    // band, so the shell floats ONLY while a definite-error line is showing.
    const baseComposer = css.match(/^\.composer \{[^}]*\}/m)?.[0] ?? ''
    expect(baseComposer).toContain('max(12px, env(safe-area-inset-bottom))')
    expect(baseComposer).not.toContain('+ 56px')
    expect(css).toContain('.composer:has(.composer-status)')
    expect(css).toContain('calc(max(12px, env(safe-area-inset-bottom)) + 56px)')
    expect(css).toContain('calc(max(10px, env(safe-area-inset-bottom)) + 56px)')
    const mobileComposer = css.match(/@media \(max-width: 768px\) \{[^}]*\.composer \{[^}]*\}/s)?.[0] ?? ''
    expect(mobileComposer).not.toContain('+ 56px')

    fireEvent.click(dismiss)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('scheduled disposition: cleared immediately and completely silent (UAT3)', async () => {
    const actions = {
      ...baseActions,
      onSend: vi.fn(async () => ({ accepted: true, tuiOwned: true, disposition: 'scheduled' })),
    }
    const input = renderComposer(actions)
    fireEvent.change(input, { target: { value: 'into tui' } })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(actions.onSend).toHaveBeenCalledTimes(1))
    expect(input.value).toBe('')
    expect(document.body.textContent).not.toContain('Đã gửi vào TUI')
    expect(document.querySelector('.composer-status')).toBeNull()
    expect(input.value).toBe('')
  })
})

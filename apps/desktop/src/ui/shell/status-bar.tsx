import { observer, useService } from '@rabjs/react'
import { syncState } from '@stride/core'
import type { GitSurface, SyncState } from '@stride/core'
import { GitBranch, RefreshCw, Search, Settings, Sparkles } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { t } from '../../i18n'
import { ChatService } from '../../services/chat/chat.service'
import { isCommitGateOutput, startCommitGateFix } from '../../services/git/commit-gate'
import { LayoutService } from '../../services/layout/layout.service'
import { GitService } from '../../services/git/git.service'
import { SettingsPageService } from '../../services/settings/settings-page.service'
import { UpdateCheckService } from '../../services/update/update-check'
import { VaultService } from '../../services/vault/vault.service'
import { APP_VERSION } from '../../version'
import { Button } from '../primitives/button'
import { Tip } from '../primitives/tooltip'
import { Mark } from '../primitives/icon'
import { VaultSwitcher } from './rail-chrome'
import { Popover, PopoverContent, PopoverTrigger } from '../primitives/popover'

function gitSyncFailed(surface: GitSurface, output: string): boolean {
  if (surface !== 'ready') return false
  if (output === 'Git is not available in the browser') return false
  if (output === 'Git is turned off.') return false
  return output.length > 0
}

function gitBadge(surface: GitSurface, state: SyncState): string {
  if (surface === 'unavailable') return t('git.badge.unavailable')
  if (surface === 'disabled') return t('git.badge.disabled')
  if (surface === 'blocked') return t('git.badge.blocked')
  if (surface === 'needs-init') return t('git.badge.needsInit')
  if (state === 'pull_required') return t('git.badge.pullRequired')
  if (state === 'idle') return t('git.badge.idle')
  if (state === 'syncing') return t('git.badge.syncing')
  if (state === 'conflict') return t('git.badge.conflict')
  if (state === 'error') return t('git.badge.error')
  return state
}

export const GitSolveButton = observer(function GitSolveButton({ output }: { output: string }) {
  const { t: translate } = useTranslation()
  const chat = useService(ChatService)
  const layout = useService(LayoutService)
  return (
    <Button
      tone="quiet"
      size="sm"
      className="statusbar-item statusbar-action statusbar-git-solve"
      data-testid="statusbar-git-solve"
      disabled={chat.running}
      icon={<span className="statusbar-icon statusbar-icon-ai"><Mark icon={Sparkles} size={14} /></span>}
      onClick={() => {
        startCommitGateFix(output, {
          running: chat.running,
          ask: (text) => chat.ask(text),
          openChat: () => layout.setRightPanelTab('chat'),
        })
      }}
    >
      {translate('git.solveWithAi')}
    </Button>
  )
})

export const GitStatusBadge = observer(function GitStatusBadge() {
  const { t: translate } = useTranslation()
  const git = useService(GitService)
  const state = syncState({
    busy: git.busy,
    conflict: git.conflicts.length > 0,
    behind: git.behind,
    error: gitSyncFailed(git.surface, git.output),
  })
  const tone =
    git.surface === 'ready'
      ? state === 'error' || state === 'conflict'
        ? ' is-error'
        : state === 'syncing'
          ? ' is-syncing'
          : state === 'pull_required'
            ? ' is-warning'
            : ''
      : ''
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button tone="quiet" size="sm" className={`git-status-badge${tone}`} data-testid="git-status-badge">
          {gitBadge(git.surface, state)}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="git-sync-popover" side="top" data-testid="git-sync-popover">
        <p>{git.branch}</p>
        <p>{translate('git.ahead', { count: git.ahead })}</p>
        <p>{translate('git.behind', { count: git.behind })}</p>
        {state === 'error' ? <p>{git.output}</p> : null}
      </PopoverContent>
    </Popover>
  )
})

function indexStatusLabel(
  phase: VaultService['indexPhase'],
  work: VaultService['indexWork'],
  done: number,
  total: number,
): string {
  if (work === 'embedding' && (phase === 'rebuilding' || phase === 'ready')) {
    return t('shell.indexEmbedding', { done, total })
  }
  if (phase === 'rebuilding') return t('shell.indexProgress', { done, total })
  if (phase === 'ready') return t('shell.indexReady')
  if (phase === 'error') return t('shell.indexFailed')
  return ''
}

/** Save feedback in the status bar: "saved" confirms briefly then folds away
   (the element collapses via `.save-status:empty`); pending/saving and error
   states stay visible until they resolve. */
export const SaveStatus = observer(function SaveStatus() {
  const { t } = useTranslation()
  const vault = useService(VaultService)
  const [showSaved, setShowSaved] = useState(false)
  useEffect(() => {
    if (vault.saveStatus !== 'saved') {
      setShowSaved(false)
      return
    }
    setShowSaved(true)
    const timer = setTimeout(() => setShowSaved(false), 2600)
    return () => clearTimeout(timer)
  }, [vault.saveStatus])
  const status = vault.saveStatus
  const heldId = vault.pendingId || vault.activeId
  // The banner owns this state. pending/saving here means the write was refused.
  const conflictHeld = heldId !== '' && vault.diskConflicts.some((item) => item.id === heldId)
  if (status === 'error') {
    return (
      <>
        <span className="statusbar-item save-status is-error" data-testid="save-status">
          {t('shell.saveFailed')}
        </span>
        <Button
          tone="quiet"
          size="sm"
          className="statusbar-item statusbar-action statusbar-save-retry"
          data-testid="save-retry"
          onClick={() => { void vault.flush() }}
        >
          {t('common.retry')}
        </Button>
      </>
    )
  }
  return (
    <span
      className={!conflictHeld && (status === 'pending' || status === 'saving') ? 'statusbar-item save-status is-saving' : 'statusbar-item save-status is-saved'}
      data-testid="save-status"
    >
      {!conflictHeld && (status === 'pending' || status === 'saving') ? t('shell.saving') : showSaved ? t('shell.saved') : ''}
    </span>
  )
})

export const StatusBar = observer(function StatusBar() {
  const { t: translate } = useTranslation()
  const vault = useService(VaultService)
  const git = useService(GitService)
  const layout = useService(LayoutService)
  const settingsPage = useService(SettingsPageService)
  const updateCheck = useService(UpdateCheckService)
  const indexRetry = !vault.embeddingBusy && (
    vault.indexPhase === 'error'
    || (vault.indexPhase === 'ready' && vault.indexWork === 'embedding')
  )
  return (
    <footer className="statusbar" data-testid="statusbar">
      <VaultSwitcher side="top" />
      {git.branch ? (
        <span className="statusbar-item" data-testid="statusbar-branch">
          <span className="statusbar-icon statusbar-icon-git"><Mark icon={GitBranch} size={14} /></span>
          {git.branch}
        </span>
      ) : null}
      <GitStatusBadge />
      {isCommitGateOutput(git.output) ? <GitSolveButton output={git.output} /> : null}
      {indexRetry ? (
        <Tip content={vault.indexPhase === 'error' ? translate('shell.indexFailedTitle') : translate('shell.indexEmbeddingTitle')}>
        <Button
          tone="quiet"
          size="sm"
          className="statusbar-item statusbar-action statusbar-index-error"
          data-testid="index-status"
          icon={<Mark icon={Search} size={14} />}
          onClick={() => (vault.indexPhase === 'error' ? vault.retryIndex() : vault.retryMisses())}
        >
          {indexStatusLabel(vault.indexPhase, vault.indexWork, vault.indexDone, vault.indexTotal)}
          <span data-testid="index-retry">{translate('common.retry')}</span>
        </Button>
        </Tip>
      ) : (
        <span
          className={`statusbar-item statusbar-index${vault.indexPhase === 'rebuilding' || vault.embeddingBusy ? ' is-busy' : ''}`}
          data-testid="index-status"
        >
          <Mark icon={Search} size={14} />
          {indexStatusLabel(vault.indexPhase, vault.indexWork, vault.indexDone, vault.indexTotal)}
        </span>
      )}
      <span className="statusbar-spacer" />
      {updateCheck.supported ? (
        <Tip content={translate('shell.checkUpdates')}>
        <Button
          tone="quiet"
          size="sm"
          className="statusbar-item statusbar-action"
          data-testid="statusbar-update-check"
          disabled={updateCheck.feedback === 'checking'}
          icon={<span className="statusbar-icon statusbar-icon-update"><Mark icon={RefreshCw} size={14} /></span>}
          onClick={() => void updateCheck.manualCheck()}
        >
          {updateCheck.feedback === 'checking' ? translate('shell.checking') : translate('shell.checkUpdates')}
        </Button>
        </Tip>
      ) : null}
      {updateCheck.feedbackText ? (
        <span className="statusbar-item" data-testid="statusbar-update-feedback">
          {updateCheck.feedbackText}
        </span>
      ) : null}
      <SaveStatus />
      <Button
        tone="quiet"
        size="sm"
        className="statusbar-item statusbar-action"
        data-testid="statusbar-ai"
        icon={<span className="statusbar-icon statusbar-icon-ai"><Mark icon={Sparkles} size={14} /></span>}
        onClick={() => layout.setRightPanelTab('chat')}
      >
        {translate('shell.askAi')}
      </Button>
      <Button
        tone="quiet"
        size="sm"
        className="statusbar-item statusbar-action"
        data-testid="statusbar-settings"
        aria-label={translate('shell.settings')}
        icon={<Mark icon={Settings} size={14} />}
        onClick={() => settingsPage.show()}
      >
        {translate('shell.settings')}
      </Button>
      <span className="statusbar-item statusbar-version" data-testid="statusbar-version">v{APP_VERSION}</span>
    </footer>
  )
})

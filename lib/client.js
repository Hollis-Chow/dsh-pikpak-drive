/**
 * dsh-pikpak-drive — browser half.
 *
 * A plain ModuleLoader bundle (no build step): it registers one sidebar entry
 * and the central panel keyed by that entry. The panel talks to the host half
 * at /api/pikpak-drive and turns a right-click on a file into a download that
 * lands in the current conversation.
 */
window.__ModuleLoader__.load({
  id: 'dsh-pikpak-drive',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'pikpak-drive'
    const API_PREFIX = '/api/pikpak-drive'
    const ICON_SIZE = 16
    const MENU_WIDTH = 264

    /* ------------------------------------------------------------------ */
    /* helpers                                                             */
    /* ------------------------------------------------------------------ */

    function apiUrl(suffix) {
      try {
        const origin = typeof location !== 'undefined' && location.origin && location.origin !== 'null'
          ? location.origin
          : ''
        return origin + API_PREFIX + suffix
      } catch {
        return API_PREFIX + suffix
      }
    }

    async function getJson(suffix, signal) {
      const response = await fetch(apiUrl(suffix), { signal, headers: { accept: 'application/json' } })
      return readJson(response)
    }

    async function postJson(suffix, body, signal) {
      const response = await fetch(apiUrl(suffix), {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      return readJson(response)
    }

    async function readJson(response) {
      let payload
      try {
        payload = await response.json()
      } catch {
        payload = undefined
      }
      if (!response.ok) {
        const message = payload && typeof payload.error === 'string'
          ? payload.error
          : `請求失敗（HTTP ${response.status}）`
        const error = new Error(message)
        error.status = response.status
        throw error
      }
      if (payload && payload.ok === false) {
        throw new Error(typeof payload.error === 'string' ? payload.error : '伺服器回報失敗')
      }
      return payload
    }

    function formatSize(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value <= 0) return '—'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let size = value
      let unit = 0
      while (size >= 1024 && unit < units.length - 1) {
        size /= 1024
        unit += 1
      }
      return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
    }

    function formatDate(value) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value).slice(0, 10)
      const pad = number => String(number).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    }

    function pickCurrentSessionId(state) {
      if (!state || !Array.isArray(state.ids)) return ''
      for (const id of state.ids) {
        const summary = state.byId?.[id]
        const retained = summary?.retainedBy?.mainView
        if (typeof retained === 'number' ? retained > 0 : Boolean(retained)) return String(id)
      }
      return ''
    }

    function readViewPreference() {
      try {
        return window.localStorage.getItem('pikpak-drive.view') === 'icons' ? 'icons' : 'list'
      } catch {
        return 'list'
      }
    }

    /* Windows Explorer ordering: folders first, then case-insensitive name. */
    function sortEntries(list) {
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
      return [...list].sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
        return collator.compare(a.name, b.name)
      })
    }

    /* ------------------------------------------------------------------ */
    /* styles (inline, so the panel follows the shell's light/dark theme)   */
    /* ------------------------------------------------------------------ */

    const border = '1px solid rgba(128,128,128,.28)'
    const subtle = 'rgba(128,128,128,.14)'

    const sx = {
      panel: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, fontSize: 13, color: 'inherit' },
      bar: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: border, flex: '0 0 auto' },
      title: { fontWeight: 600, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 },
      crumb: { display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, overflow: 'hidden', flex: '1 1 auto' },
      crumbItem: { background: 'transparent', border: 0, padding: '2px 4px', borderRadius: 4, cursor: 'pointer', color: 'inherit', fontSize: 12, whiteSpace: 'nowrap', opacity: .9 },
      crumbSep: { opacity: .45, fontSize: 11 },
      button: { border, background: 'transparent', color: 'inherit', borderRadius: 6, padding: '3px 8px', fontSize: 12, cursor: 'pointer' },
      muted: { opacity: .62, fontSize: 12 },
      listWrap: { flex: '1 1 auto', minHeight: 0, overflow: 'auto' },
      row: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 12px', cursor: 'default', borderBottom: '1px solid transparent', userSelect: 'none' },
      rowSelected: { background: 'rgba(96,150,255,.16)' },
      rowHover: { background: subtle },
      name: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      col: { flex: '0 0 auto', color: 'inherit', opacity: .62, fontSize: 11.5, fontVariantNumeric: 'tabular-nums' },
      dots: { flex: '0 0 auto', border: 0, background: 'transparent', color: 'inherit', opacity: .7, cursor: 'pointer', fontSize: 15, lineHeight: 1, padding: '0 2px' },
      footer: { flex: '0 0 auto', borderTop: border, padding: '7px 12px', display: 'flex', gap: 8, alignItems: 'center', minHeight: 32 },
      dot: { width: 7, height: 7, borderRadius: '50%', background: '#3fb950', flex: '0 0 auto' },
      dotOff: { background: '#d29922' },
      dotBad: { background: '#f85149' },
      menu: { position: 'fixed', zIndex: 10000, width: MENU_WIDTH, background: 'var(--dsh-menu-bg, #26262b)', color: 'var(--dsh-menu-fg, #f2f2f3)', border: '1px solid rgba(255,255,255,.12)', borderRadius: 8, boxShadow: '0 10px 34px rgba(0,0,0,.36)', overflow: 'hidden', padding: '4px' },
      menuItem: { display: 'block', width: '100%', textAlign: 'left', border: 0, background: 'transparent', color: 'inherit', padding: '7px 9px', borderRadius: 6, cursor: 'pointer', fontSize: 12.5 },
      menuHint: { display: 'block', opacity: '.55', fontSize: 11, marginTop: 2 },
      menuHead: { padding: '6px 9px 4px', opacity: '.6', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      empty: { padding: '26px 16px', textAlign: 'center', opacity: .66, fontSize: 12.5, lineHeight: 1.7 },
      viewToggle: { display: 'flex', alignItems: 'center', gap: 2, marginLeft: 'auto', flex: '0 0 auto' },
      viewButton: { border: 0, background: 'transparent', color: 'inherit', borderRadius: 6, padding: '4px 7px', cursor: 'pointer', display: 'flex', alignItems: 'center', opacity: .55 },
      viewButtonActive: { background: subtle, opacity: 1 },
      tileWrap: { display: 'flex', flexWrap: 'wrap', alignContent: 'flex-start', gap: 4, padding: '10px 8px' },
      tile: { width: 104, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5, padding: '10px 4px 8px', borderRadius: 8, cursor: 'default', userSelect: 'none', textAlign: 'center', border: '1px solid transparent' },
      tileSelected: { background: 'rgba(96,150,255,.16)', borderColor: 'rgba(96,150,255,.45)' },
      tileHover: { background: subtle },
      tileThumb: { width: 56, height: 56, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 6, background: 'rgba(128,128,128,.08)', overflow: 'hidden', flex: '0 0 auto' },
      tileName: { fontSize: 11.5, lineHeight: 1.3, maxHeight: '2.6em', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', wordBreak: 'break-word' },
      tileMeta: { fontSize: 10.5, opacity: .6, lineHeight: 1.2 },
    }

    /* ------------------------------------------------------------------ */
    /* icons                                                               */
    /* ------------------------------------------------------------------ */

    function DriveIcon({ size = ICON_SIZE }) {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M2.2 6.4c0-1.2.9-2.1 2.1-2.1h1.6l1.2 1.4h4.7c1.2 0 2.1.9 2.1 2.1v3.4c0 1.2-.9 2.1-2.1 2.1H4.3c-1.2 0-2.1-.9-2.1-2.1V6.4z' }),
        h('path', { d: 'M8 6.8v3.4M6.5 8.6 8 10.1l1.5-1.5' }),
      )
    }

    function FolderIcon({ size = 14 }) {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: size, height: size, fill: 'currentColor', opacity: .8, 'aria-hidden': true },
        h('path', { d: 'M1.6 4.3c0-.7.6-1.2 1.2-1.2h2.5l1.1 1.3h6.8c.7 0 1.2.6 1.2 1.2v5.9c0 .7-.6 1.2-1.2 1.2H2.8c-.7 0-1.2-.6-1.2-1.2V4.3z' }),
      )
    }

    function FileIcon({ size = 14 }) {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, opacity: .8, 'aria-hidden': true },
        h('path', { d: 'M4 1.8h4.6L12 5.3v8.9H4V1.8z' }),
        h('path', { d: 'M8.5 1.9v3.5H12' }),
      )
    }

    function ImageIcon({ size = 32 }) {
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, opacity: .75, 'aria-hidden': true },
        h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
        h('circle', { cx: 8.5, cy: 9, r: 1.6 }),
        h('path', { d: 'M5 18l4.5-4.5 3 3L16 13l3 3' }),
      )
    }

    function VideoIcon({ size = 32 }) {
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, opacity: .75, 'aria-hidden': true },
        h('rect', { x: 3, y: 5, width: 13, height: 14, rx: 2 }),
        h('path', { d: 'M16 10l5-3v10l-5-3' }),
      )
    }

    function AudioIcon({ size = 32 }) {
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, opacity: .75, 'aria-hidden': true },
        h('path', { d: 'M9 18V6l10-2v12' }),
        h('circle', { cx: 6.5, cy: 18, r: 2.5 }),
        h('circle', { cx: 16.5, cy: 16, r: 2.5 }),
      )
    }

    function ListViewIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'currentColor', 'aria-hidden': true },
        h('path', { d: 'M2 3h12v2H2V3zm0 4h12v2H2V7zm0 4h12v2H2v-2z' }),
      )
    }

    function GridViewIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, 'aria-hidden': true },
        h('rect', { x: 2.5, y: 2.5, width: 5, height: 5, rx: 1 }),
        h('rect', { x: 8.5, y: 2.5, width: 5, height: 5, rx: 1 }),
        h('rect', { x: 2.5, y: 8.5, width: 5, height: 5, rx: 1 }),
        h('rect', { x: 8.5, y: 8.5, width: 5, height: 5, rx: 1 }),
      )
    }

    /**
     * An <img> that falls back to its children the moment the source fails to
     * load (thumbnail unavailable, auth-blocked, offline).
     */
    function Thumb({ src, style, children }) {
      const [broken, setBroken] = React.useState(false)
      if (src && !broken) {
        return h('img', {
          src,
          alt: '',
          draggable: false,
          style: { ...style, objectFit: 'cover' },
          onError: () => setBroken(true),
        })
      }
      return h('div', { style }, children)
    }

    /* ------------------------------------------------------------------ */
    /* panel                                                               */
    /* ------------------------------------------------------------------ */

    function useTargetSession(ctx, props) {
      /* props.key on a keyed slot is the slot cell key ("pikpak-drive"), not a
       * session id. Only an explicit sessionId prop can pin the target. */
      const direct = props && props.sessionId
      const initial = () => (direct ? String(direct) : readCurrent(ctx))
      const [sessionId, setSessionId] = React.useState(initial)

      React.useEffect(() => {
        if (direct) return undefined
        let observable
        try {
          observable = ctx?.sessions?.list
        } catch {
          /* no session service in this runtime: keep the snapshot we have */
          return undefined
        }
        if (!observable || typeof observable.subscribe !== 'function') return undefined
        const sync = () => setSessionId(readCurrent(ctx))
        sync()
        let off
        try {
          off = observable.subscribe(sync)
        } catch {
          off = undefined
        }
        return () => {
          try {
            if (typeof off === 'function') off()
          } catch {
            /* the list already went away */
          }
        }
      }, [])

      return sessionId
    }

    function readCurrent(ctx) {
      try {
        return pickCurrentSessionId(ctx?.sessions?.list?.getSnapshot?.())
      } catch {
        return ''
      }
    }

    /* ------------------------------------------------------------------ */
    /* panel boundary                                                      */
    /* ------------------------------------------------------------------ */

    /**
     * The main column shows THIS panel as soon as its entry is selected, so a
     * render error here would otherwise take the whole application shell down
     * with it. Keep the blast radius inside the panel.
     */
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failure: null }
      }

      static getDerivedStateFromError(failure) {
        return { failure }
      }

      componentDidCatch(failure) {
        try {
          console.error('[pikpak-drive] panel crashed', failure)
        } catch { /* console is gone */ }
      }

      render() {
        const failure = this.state.failure
        if (!failure) return this.props.children
        const message = failure && (failure.message || String(failure))
        return h('div', {
          style: {
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
            justifyContent: 'center',
            alignItems: 'center',
            padding: '24px',
            fontSize: '13px',
            lineHeight: 1.5,
            textAlign: 'center',
            color: 'var(--dsw-color-text-secondary, #8b8b8b)',
          },
        },
          h('div', { style: { fontWeight: 600 } }, 'PikPak Drive 面板無法顯示'),
          h('div', { style: { maxWidth: '46ch' } }, String(message || '未知錯誤')),
          h('button', {
            type: 'button',
            onClick: () => this.setState({ failure: null }),
            style: {
              marginTop: '4px',
              padding: '4px 12px',
              borderRadius: '6px',
              border: '1px solid var(--dsw-color-border, #3a3a3a)',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
            },
          }, '重試'),
        )
      }
    }

    function Panel(props) {
      const ctx = props?.ctx
      const sessionId = useTargetSession(ctx, props)

      const [stack, setStack] = React.useState([{ id: '', name: '我的 PikPak' }])
      const [entries, setEntries] = React.useState([])
      const [nextToken, setNextToken] = React.useState(null)
      const [phase, setPhase] = React.useState('idle')
      const [error, setError] = React.useState('')
      const [hoverId, setHoverId] = React.useState('')
      const [selectedId, setSelectedId] = React.useState('')
      const [menu, setMenu] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [note, setNote] = React.useState('')
      const [status, setStatus] = React.useState(null)
      const [view, setView] = React.useState(readViewPreference)
      const reloadRef = React.useRef(0)
      const sessionRef = React.useRef(sessionId)

      React.useEffect(() => {
        sessionRef.current = sessionId
      }, [sessionId])

      const current = stack[stack.length - 1]

      const load = React.useCallback(async (folder, token, append) => {
        const ticket = ++reloadRef.current
        setPhase(append ? 'more' : 'loading')
        setError('')
        try {
          const sessionPart = sessionRef.current ? `&sessionId=${encodeURIComponent(sessionRef.current)}` : ''
          const query = `?parent=${encodeURIComponent(folder.id)}${token ? `&token=${encodeURIComponent(token)}` : ''}${sessionPart}`
          const payload = await getJson(`/list${query}`)
          if (ticket !== reloadRef.current) return
          setEntries(previous => (append ? previous.concat(payload.entries ?? []) : (payload.entries ?? [])))
          setNextToken(payload.nextToken ?? null)
          setPhase('ready')
        } catch (failure) {
          if (ticket !== reloadRef.current) return
          setPhase('error')
          setError(describeFailure(failure))
        }
      }, [])

      const loadStatus = React.useCallback(async () => {
        try {
          const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
          setStatus(await getJson(`/status${query}`))
        } catch {
          setStatus(null)
        }
      }, [sessionId])

      React.useEffect(() => {
        load(current, null, false)
      }, [])

      React.useEffect(() => {
        loadStatus()
      }, [loadStatus])

      React.useEffect(() => {
        if (!menu) return undefined
        const close = () => setMenu(null)
        const onKey = event => {
          if (event.key === 'Escape') close()
        }
        window.addEventListener('mousedown', close)
        window.addEventListener('scroll', close, true)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('mousedown', close)
          window.removeEventListener('scroll', close, true)
          window.removeEventListener('keydown', onKey)
        }
      }, [menu])

      function openFolder(entry) {
        const nextStack = stack.concat({ id: entry.id, name: entry.name })
        setStack(nextStack)
        setSelectedId('')
        setNote('')
        load(nextStack[nextStack.length - 1], null, false)
      }

      function goBack() {
        if (stack.length <= 1) return
        const nextStack = stack.slice(0, -1)
        setStack(nextStack)
        setSelectedId('')
        setNote('')
        load(nextStack[nextStack.length - 1], null, false)
      }

      function goTo(index) {
        const nextStack = stack.slice(0, index + 1)
        setStack(nextStack)
        setSelectedId('')
        setNote('')
        load(nextStack[nextStack.length - 1], null, false)
      }

      function changeView(next) {
        setView(next)
        try {
          window.localStorage.setItem('pikpak-drive.view', next)
        } catch {
          /* storage unavailable */
        }
      }

      function openMenu(entry, event) {
        if (event) {
          event.preventDefault()
          event.stopPropagation()
          const x = Math.min(event.clientX, window.innerWidth - MENU_WIDTH - 12)
          const y = Math.min(event.clientY, window.innerHeight - 168)
          setMenu({ entry, x: Math.max(8, x), y: Math.max(8, y) })
        } else {
          setMenu({ entry, x: Math.max(8, window.innerWidth / 2 - MENU_WIDTH / 2), y: 120 })
        }
      }

      async function run(mode, entry) {
        setMenu(null)
        if (mode === 'attach' && !sessionId) {
          setNote('找不到目前開啟中的對話：請先選一個對話，再附加檔案。')
          return
        }
        setBusy({ id: entry.id, mode })
        setNote(`正在從 PikPak 取得「${entry.name}」…`)
        try {
          const payload = await postJson('/import', {
            sessionId,
            fileId: entry.id,
            mode,
            attach: mode === 'workspace' ? false : undefined,
          })
          const where = payload.mode === 'workspace'
            ? `已存入工作區 ${payload.savedRelative}`
            : `已附加到對話（${formatSize(payload.size)}）`
          setNote(`完成：${where}。${payload.mode === 'workspace' ? '可直接要求我修改它。' : '模型已可讀取。'}`)
        } catch (failure) {
          setNote(`失敗：${describeFailure(failure)}`)
        } finally {
          setBusy(null)
        }
      }

      const toolsReady = Boolean(status?.tools?.ls && status?.tools?.get)
      const statusColor = status === null ? sx.dotOff : toolsReady ? sx.dot : sx.dotBad
      const statusText = status === null
        ? '正在檢查 PikPak MCP…'
        : toolsReady
          ? 'PikPak MCP 已連線'
          : '找不到 PikPak MCP 工具，請先在設定中連線'

      return h(
        'div',
        { style: sx.panel, onContextMenu: event => event.preventDefault() },
        h(
          'div',
          { style: sx.bar },
          h('span', { style: sx.title }, h(DriveIcon, { size: 15 }), 'PikPak Drive'),
          h(
            'div',
            { style: sx.crumb },
            stack.map((node, index) => h(
              React.Fragment,
              { key: `${node.id}:${index}` },
              index > 0 ? h('span', { style: sx.crumbSep }, '/') : null,
              h('button', {
                type: 'button',
                style: { ...sx.crumbItem, fontWeight: index === stack.length - 1 ? 600 : 400 },
                title: node.name,
                onClick: () => { if (index !== stack.length - 1) goTo(index) },
              }, index === 0 ? '我的 PikPak' : node.name),
            )),
          ),
          stack.length > 1
            ? h('button', { type: 'button', style: sx.button, onClick: goBack, title: '上一層' }, '↑ 上層')
            : null,
          h('button', {
            type: 'button',
            style: sx.button,
            onClick: () => { load(current, null, false); loadStatus() },
            title: '重新整理',
          }, '重新整理'),
          h(
            'div',
            { style: sx.viewToggle },
            h('button', {
              type: 'button',
              style: { ...sx.viewButton, ...(view === 'list' ? sx.viewButtonActive : null) },
              title: '清單檢視',
              onClick: () => changeView('list'),
            }, h(ListViewIcon)),
            h('button', {
              type: 'button',
              style: { ...sx.viewButton, ...(view === 'icons' ? sx.viewButtonActive : null) },
              title: '中等圖示檢視',
              onClick: () => changeView('icons'),
            }, h(GridViewIcon)),
          ),
        ),
        h(
          'div',
          { style: { ...sx.bar, borderBottom: border, paddingTop: 6, paddingBottom: 6 } },
          h('span', { style: { ...sx.dot, ...statusColor } }),
          h('span', { style: sx.muted }, statusText),
          h('span', { style: { ...sx.muted, marginLeft: 'auto' } },
            status?.workspace
              ? `工作區：${shortenPath(status.workspace)}`
              : sessionId ? '此對話沒有工作區（僅可附加）' : '未偵測到開啟中的對話'),
        ),
        h(
          'div',
          { style: sx.listWrap },
          phase === 'loading'
            ? h('div', { style: sx.empty }, '載入中…')
            : phase === 'error'
              ? h('div', { style: sx.empty }, h('div', null, '讀取失敗'), h('div', { style: { opacity: .75 } }, error), h('button', { type: 'button', style: { ...sx.button, marginTop: 10 }, onClick: () => load(current, null, false) }, '重試'))
              : entries.length === 0
                ? h('div', { style: sx.empty }, '這個資料夾是空的。', h('div', { style: { opacity: .7, marginTop: 6 } }, '右鍵點選檔案即可下載到對話或工作區。'))
                : view === 'icons'
                  ? h('div', { style: sx.tileWrap }, sortEntries(entries).map(entry => renderTile(entry)))
                  : sortEntries(entries).map(entry => renderRow(entry)),
          phase !== 'loading' && phase !== 'error' && nextToken
            ? h('div', { style: { padding: '10px 12px' } }, h('button', { type: 'button', style: sx.button, onClick: () => load(current, nextToken, true), disabled: phase === 'more' }, phase === 'more' ? '載入中…' : '載入更多'))
            : null,
        ),
        h(
          'div',
          { style: sx.footer },
          busy
            ? h('span', { style: sx.muted }, '處理中…')
            : h('span', { style: { ...sx.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, note || '右鍵點選檔案 → 附加到對話，或下載到工作區'),
        ),
        menu ? renderMenu(menu) : null,
      )

      function renderRow(entry) {
        const isSelected = selectedId === entry.id
        const isHover = hoverId === entry.id
        const isBusy = busy?.id === entry.id
        const rowStyle = {
          ...sx.row,
          ...(isSelected ? sx.rowSelected : null),
          ...(isHover && !isSelected ? sx.rowHover : null),
          opacity: isBusy ? .55 : 1,
        }
        return h(
          'div',
          {
            key: entry.id,
            style: rowStyle,
            onMouseEnter: () => setHoverId(entry.id),
            onMouseLeave: () => setHoverId(previous => (previous === entry.id ? '' : previous)),
            onClick: () => setSelectedId(entry.id),
            onDoubleClick: () => (entry.kind === 'folder' ? openFolder(entry) : run('attach', entry)),
            onContextMenu: event => openMenu(entry, event),
            title: entry.kind === 'folder' ? '雙擊進入資料夾' : '雙擊附加到對話 · 右鍵選擇更多',
          },
          entry.kind === 'folder' ? h(FolderIcon) : h(FileIcon),
          h('span', { style: sx.name }, entry.name),
          entry.kind === 'folder'
            ? h('span', { style: sx.col }, '資料夾')
            : h('span', { style: sx.col }, formatSize(entry.size)),
          h('span', { style: { ...sx.col, width: 78, textAlign: 'right' } }, formatDate(entry.modified)),
          isHover || isSelected
            ? h('button', {
              type: 'button',
              style: sx.dots,
              title: '更多動作',
              onClick: event => {
                event.stopPropagation()
                setSelectedId(entry.id)
                openMenu(entry, undefined)
              },
            }, '⋯')
            : h('span', { style: { width: 20 } }),
        )
      }

      function renderTile(entry) {
        const isSelected = selectedId === entry.id
        const isHover = hoverId === entry.id
        const isBusy = busy?.id === entry.id
        const tileStyle = {
          ...sx.tile,
          ...(isSelected ? sx.tileSelected : null),
          ...(isHover && !isSelected ? sx.tileHover : null),
          opacity: isBusy ? .55 : 1,
        }
        const meta = entry.kind === 'folder' ? '資料夾' : formatSize(entry.size)
        return h(
          'div',
          {
            key: entry.id,
            style: tileStyle,
            onMouseEnter: () => setHoverId(entry.id),
            onMouseLeave: () => setHoverId(previous => (previous === entry.id ? '' : previous)),
            onClick: () => setSelectedId(entry.id),
            onDoubleClick: () => (entry.kind === 'folder' ? openFolder(entry) : run('attach', entry)),
            onContextMenu: event => openMenu(entry, event),
            title: entry.kind === 'folder' ? '雙擊進入資料夾' : '雙擊附加到對話 · 右鍵選擇更多',
          },
          renderTileArt(entry),
          h('span', { style: sx.tileName, title: entry.name }, entry.name),
          h('span', { style: sx.tileMeta }, meta),
        )
      }

      function renderTileArt(entry) {
        const box = sx.tileThumb
        if (entry.kind === 'folder') {
          return h('div', { style: box }, h(FolderIcon, { size: 34 }))
        }
        const media = entry.mediaType || 'file'
        let src = null
        let fallback
        if (media === 'image') {
          src = entry.thumbnail || null
          fallback = h(ImageIcon, { size: 32 })
        } else if (media === 'video') {
          src = entry.thumbnail || null
          fallback = h(VideoIcon, { size: 32 })
        } else if (media === 'audio') {
          fallback = h(AudioIcon, { size: 32 })
        } else {
          src = entry.icon || null
          fallback = h(FileIcon, { size: 30 })
        }
        return h(Thumb, { src, style: box }, fallback)
      }

      function renderMenu(spot) {
        const entry = spot.entry
        const item = (label, hint, action) => h(
          'button',
          {
            type: 'button',
            style: sx.menuItem,
            onMouseDown: event => event.stopPropagation(),
            onMouseEnter: event => { event.currentTarget.style.background = 'rgba(255,255,255,.08)' },
            onMouseLeave: event => { event.currentTarget.style.background = 'transparent' },
            onClick: action,
          },
          label,
          hint ? h('span', { style: sx.menuHint }, hint) : null,
        )
        return h(
          'div',
          {
            style: { ...sx.menu, left: spot.x, top: spot.y },
            onContextMenu: event => event.preventDefault(),
            onMouseDown: event => event.stopPropagation(),
          },
          h('div', { style: sx.menuHead }, entry.name),
          entry.kind === 'folder'
            ? item('開啟資料夾', null, () => { setMenu(null); openFolder(entry) })
            : item('附加到對話', '唯讀參考：模型可直接讀取內容', () => run('attach', entry)),
          entry.kind === 'folder'
            ? null
            : item('下載到工作區', '存一份可編輯副本到 PikPak/ 資料夾', () => run('workspace', entry)),
          entry.kind === 'folder'
            ? null
            : item('下載並附加', '存副本＋同時讓模型讀取', async () => {
              setMenu(null)
              await runWorkspaceWithAttach(entry)
            }),
        )
      }

      async function runWorkspaceWithAttach(entry) {
        setMenu(null)
        if (!sessionId) {
          setNote('找不到目前開啟中的對話：請先選一個對話。')
          return
        }
        setBusy({ id: entry.id, mode: 'workspace' })
        setNote(`正在下載並附加「${entry.name}」…`)
        try {
          const payload = await postJson('/import', { sessionId, fileId: entry.id, mode: 'workspace', attach: true })
          setNote(`完成：已存入工作區 ${payload.savedRelative}，並附加到對話。`)
        } catch (failure) {
          setNote(`失敗：${describeFailure(failure)}`)
        } finally {
          setBusy(null)
        }
      }
    }

    function shortenPath(value) {
      const text = String(value)
      if (text.length <= 34) return text
      const parts = text.split(/[\\/]/)
      return `…/${parts.slice(-2).join('/')}`
    }

    function describeFailure(failure) {
      if (!failure) return '未知錯誤'
      if (typeof failure === 'string') return failure
      if (failure.name === 'AbortError') return '已取消'
      return failure.message || String(failure)
    }

    /* ------------------------------------------------------------------ */
    /* plugin entry                                                        */
    /* ------------------------------------------------------------------ */

    function apply(ctx) {
      const disposers = []

      const registerSidebar = () => {
        const dispose = ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 12,
          label: () => 'PikPak Drive',
          locale: 'pikpak-drive',
        }, slotProps => h(DriveIcon, { size: slotProps?.size ?? ICON_SIZE }))
        if (typeof dispose === 'function') disposers.push(dispose)
      }

      const registerPanel = () => {
        const dispose = ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: 'pikpak-drive',
        }, slotProps => h('div', { style: { height: '100%', minHeight: 0 } }, h(PanelBoundary, null, h(Panel, { ...slotProps, ctx }))))
        if (typeof dispose === 'function') disposers.push(dispose)
      }

      const installPanel = () => {
        if (ctx.slots && typeof ctx.slots.inject === 'function') {
          /* The main slot is declared later than client plugin boot, so a bare
           * register() would be dropped. Wait for its declaration instead. */
          const stop = ctx.slots.inject('main', () => ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: 'pikpak-drive',
          }, slotProps => h('div', { style: { height: '100%', minHeight: 0 } }, h(PanelBoundary, null, h(Panel, { ...slotProps, ctx })))))
          if (typeof stop === 'function') disposers.push(stop)
        } else {
          registerPanel()
        }
      }

      const installSidebar = () => {
        if (ctx.slots && typeof ctx.slots.inject === 'function') {
          const stop = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 12,
            label: () => 'PikPak Drive',
            locale: 'pikpak-drive',
          }, slotProps => h(DriveIcon, { size: slotProps?.size ?? ICON_SIZE })))
          if (typeof stop === 'function') disposers.push(stop)
        } else {
          registerSidebar()
        }
        installPanel()
      }

      /* A registration failure inside one plugin must never abort the boot of
       * the remaining client plugins: report it and keep the shell alive. */
      const guard = (label, run) => {
        try {
          run()
        } catch (failure) {
          try {
            console.error(`[pikpak-drive] ${label} failed`, failure)
          } catch { /* console is gone */ }
        }
      }

      if (ctx.slots) {
        guard('sidebar registration', installSidebar)
      } else if (typeof ctx.inject === 'function') {
        ctx.inject(['slots'], () => guard('sidebar registration', installSidebar))
      }

      return () => {
        for (const dispose of disposers.splice(0)) {
          try {
            dispose()
          } catch {
            /* already gone */
          }
        }
      }
    }

    const exported = { name: 'pikpak-drive', inject: ['slots', 'sessions'], apply }
    if (typeof module !== 'undefined' && module) module.exports = exported
    return exported
  },
})

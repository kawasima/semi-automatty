import { init, Terminal, FitAddon } from 'ghostty-web';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.js';
import type { ConnectionConfig, SessionState, LogEntry, ParsedCommand, CommandList, CommandListSummary, SavedConnection, SavedConnectionSummary } from '../../shared/types.js';
import { TTS } from './tts.js';
import { HandGestureDetector } from './hand-gesture.js';

// --- DOM elements ---

// Header
const btnBack = document.getElementById('btn-back') as HTMLButtonElement;
const headerTitle = document.getElementById('header-title')!;
const btnTtsToggle = document.getElementById('btn-tts-toggle') as HTMLButtonElement;
const btnHandToggle = document.getElementById('btn-hand-toggle') as HTMLButtonElement;
const btnNewList = document.getElementById('btn-new-list') as HTMLButtonElement;
const btnEditList = document.getElementById('btn-edit-list') as HTMLButtonElement;
const btnSaveList = document.getElementById('btn-save-list') as HTMLButtonElement;
const btnCancelEdit = document.getElementById('btn-cancel-edit') as HTMLButtonElement;
const btnRun = document.getElementById('btn-run') as HTMLButtonElement;
const btnAbort = document.getElementById('btn-abort') as HTMLButtonElement;
const btnFinish = document.getElementById('btn-finish') as HTMLButtonElement;

// Screens
const listScreen = document.getElementById('list-screen')!;
const executionScreen = document.getElementById('execution-screen')!;

// List screen
const listsView = document.getElementById('lists-view')!;
const detailView = document.getElementById('detail-view')!;
const listsContainer = document.getElementById('lists-container')!;
const detailCommandList = document.getElementById('detail-command-list')!;
const detailEditor = document.getElementById('detail-editor') as HTMLTextAreaElement;

// Execution screen
const commandListEl = document.getElementById('command-list')!;
const terminalContainer = document.getElementById('terminal-container')!;
const confirmBar = document.getElementById('confirm-bar')!;
const confirmComments = document.getElementById('confirm-comments')!;
const confirmCommand = document.getElementById('confirm-command')!;
const confirmPasswordInput = document.getElementById('confirm-password-input')!;
const passwordField = document.getElementById('password-field') as HTMLInputElement;
const btnConfirm = document.getElementById('btn-confirm') as HTMLButtonElement;
const btnSkip = document.getElementById('btn-skip') as HTMLButtonElement;
const logList = document.getElementById('log-list')!;
const btnDownloadLog = document.getElementById('btn-download-log') as HTMLButtonElement;

// Connection select dialog
const connectionSelectDialog = document.getElementById('connection-select-dialog') as HTMLDialogElement;
const connectionListContainer = document.getElementById('connection-list-container')!;
const btnNewConnection = document.getElementById('btn-new-connection') as HTMLButtonElement;
const btnLocalShell = document.getElementById('btn-local-shell') as HTMLButtonElement;
const btnCancelSelect = document.getElementById('btn-cancel-select') as HTMLButtonElement;

// Connection edit dialog
const connectionEditDialog = document.getElementById('connection-edit-dialog') as HTMLDialogElement;
const connectionEditTitle = document.getElementById('connection-edit-title')!;
const connName = document.getElementById('conn-name') as HTMLInputElement;
const connHost = document.getElementById('conn-host') as HTMLInputElement;
const connPort = document.getElementById('conn-port') as HTMLInputElement;
const connUsername = document.getElementById('conn-username') as HTMLInputElement;
const connKeyGroup = document.getElementById('conn-key-group')!;
const connKey = document.getElementById('conn-key') as HTMLTextAreaElement;
const connSshFields = document.getElementById('conn-ssh-fields')!;
const connLocalFields = document.getElementById('conn-local-fields')!;
const connShellPath = document.getElementById('conn-shell-path') as HTMLInputElement;
const connWorkingDir = document.getElementById('conn-working-dir') as HTMLInputElement;
const connPromptPattern = document.getElementById('conn-prompt-pattern') as HTMLInputElement;
const btnCancelConnEdit = document.getElementById('btn-cancel-conn-edit') as HTMLButtonElement;
const btnSaveConnection = document.getElementById('btn-save-connection') as HTMLButtonElement;

// Password dialog
const passwordDialog = document.getElementById('password-dialog') as HTMLDialogElement;
const connectPassword = document.getElementById('connect-password') as HTMLInputElement;
const btnCancelPassword = document.getElementById('btn-cancel-password') as HTMLButtonElement;
const btnSubmitPassword = document.getElementById('btn-submit-password') as HTMLButtonElement;

// Editor dialog
const editorDialog = document.getElementById('editor-dialog') as HTMLDialogElement;
const editorTitle = document.getElementById('editor-title')!;
const editorName = document.getElementById('editor-name') as HTMLInputElement;
const btnEditorCancel = document.getElementById('btn-editor-cancel') as HTMLButtonElement;
const btnEditorSave = document.getElementById('btn-editor-save') as HTMLButtonElement;

// Mascot
const mascot = document.getElementById('mascot')!;
const mascotBubble = document.getElementById('mascot-bubble')!;
const mascotSprite = document.getElementById('mascot-sprite')!;

// --- Mascot lip-sync ---
// Sprite: 5 frames (390px each native, 120px each scaled)
// Frame 0: mouth closed (small smile)
// Frame 1: eyes closed, mouth closed
// Frame 2: mouth open wide
// Frame 3: eyes closed, mouth open
// Frame 4: mouth closed (smile)
const FRAME_WIDTH = 120; // scaled frame width
// Lip-sync cycle: closed → open → closed → open(blink) → closed
const LIP_SYNC_FRAMES = [0, 2, 4, 3, 0, 2];
let lipSyncTimer: ReturnType<typeof setInterval> | null = null;
let lipSyncIndex = 0;

function setMascotFrame(frame: number): void {
  mascotSprite.style.backgroundPosition = `${-frame * FRAME_WIDTH}px 0`;
}

function startLipSync(): void {
  if (lipSyncTimer) return;
  lipSyncIndex = 0;
  lipSyncTimer = setInterval(() => {
    setMascotFrame(LIP_SYNC_FRAMES[lipSyncIndex]);
    lipSyncIndex = (lipSyncIndex + 1) % LIP_SYNC_FRAMES.length;
  }, 120);
}

function stopLipSync(): void {
  if (lipSyncTimer) {
    clearInterval(lipSyncTimer);
    lipSyncTimer = null;
  }
  setMascotFrame(0); // rest pose: mouth closed smile
}

// --- State ---

let terminal: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let terminalWs: WebSocket | null = null;
let controlWs: WebSocket | null = null;
let isPasswordPrompt = false;
let isWaitingForConfirm = false;
let currentLoadedList: CommandList | null = null;
let editingConnectionId: number | null = null;
let currentScreen: 'lists' | 'detail' | 'execution' = 'lists';
let isEditing = false;
const tts = new TTS();
tts.onSpeakStart = () => startLipSync();
tts.onSpeakEnd = () => stopLipSync();
const handDetector = new HandGestureDetector();
let handEnabled = false;
const logEntries: LogEntry[] = [];

// --- REST API: Command Lists ---

async function apiGetLists(): Promise<CommandListSummary[]> {
  const res = await fetch('/api/command-lists');
  return res.json();
}

async function apiGetList(id: number): Promise<CommandList> {
  const res = await fetch(`/api/command-lists/${id}`);
  return res.json();
}

async function apiCreateList(name: string, content: string): Promise<CommandList> {
  const res = await fetch('/api/command-lists', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, content }),
  });
  return res.json();
}

async function apiUpdateList(id: number, name: string, content: string): Promise<CommandList> {
  const res = await fetch(`/api/command-lists/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, content }),
  });
  return res.json();
}

async function apiDeleteList(id: number): Promise<void> {
  await fetch(`/api/command-lists/${id}`, { method: 'DELETE' });
}

async function apiCopyList(id: number, name: string): Promise<CommandList> {
  const res = await fetch(`/api/command-lists/${id}/copy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  return res.json();
}

// --- REST API: Connections ---

async function apiGetConnections(): Promise<SavedConnectionSummary[]> {
  const res = await fetch('/api/connections');
  return res.json();
}

async function apiGetConnection(id: number): Promise<SavedConnection> {
  const res = await fetch(`/api/connections/${id}`);
  return res.json();
}

async function apiCreateConnection(data: Omit<SavedConnection, 'id' | 'createdAt' | 'updatedAt'>): Promise<SavedConnection> {
  const res = await fetch('/api/connections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  return res.json();
}

async function apiUpdateConnection(id: number, data: Omit<SavedConnection, 'id' | 'createdAt' | 'updatedAt'>): Promise<SavedConnection> {
  const res = await fetch(`/api/connections/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  return res.json();
}

async function apiDeleteConnection(id: number): Promise<void> {
  await fetch(`/api/connections/${id}`, { method: 'DELETE' });
}

// --- Initialization ---

async function bootstrap(): Promise<void> {
  await init();
  setupEventListeners();
  showScreen('lists');
  renderListsView();
}

function initTerminal(): void {
  if (terminal) return;

  terminal = new Terminal({
    cursorBlink: true,
    fontSize: 14,
    scrollback: 10000,
    theme: {
      background: '#1e1e2e',
      foreground: '#cdd6f4',
    },
  });

  fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(terminalContainer);
  fitAddon.fit();

  new ResizeObserver(() => fitAddon?.fit()).observe(terminalContainer);

  terminal.onData((data: string) => {
    if (terminalWs?.readyState === WebSocket.OPEN) {
      terminalWs.send(data);
    }
  });

  terminal.onResize(({ cols, rows }: { cols: number; rows: number }) => {
    if (terminalWs?.readyState === WebSocket.OPEN) {
      terminalWs.send(JSON.stringify({ type: 'resize', cols, rows }));
    }
  });
}

// --- Screen Management ---

function showScreen(screen: 'lists' | 'detail' | 'execution'): void {
  currentScreen = screen;

  // Screens
  listScreen.classList.toggle('hidden', screen === 'execution');
  executionScreen.classList.toggle('hidden', screen !== 'execution');

  // List sub-views
  if (screen !== 'execution') {
    listsView.classList.toggle('hidden', screen !== 'lists');
    detailView.classList.toggle('hidden', screen !== 'detail');
  }

  // Header buttons
  btnBack.classList.toggle('hidden', screen === 'lists');
  btnNewList.classList.toggle('hidden', screen !== 'lists');
  btnEditList.classList.toggle('hidden', screen !== 'detail' || isEditing);
  btnSaveList.classList.toggle('hidden', screen !== 'detail' || !isEditing);
  btnCancelEdit.classList.toggle('hidden', screen !== 'detail' || !isEditing);
  btnRun.classList.toggle('hidden', screen !== 'detail' || isEditing);
  btnAbort.classList.toggle('hidden', screen !== 'execution');
  btnFinish.classList.add('hidden');

  // Mascot: show only on execution screen
  mascot.classList.toggle('hidden', screen !== 'execution');
  if (screen !== 'execution') {
    mascotBubble.classList.add('hidden');
    stopLipSync();
  }

  // Header title
  if (screen === 'lists') {
    headerTitle.textContent = 'semi-automatty';
  } else if (screen === 'detail' && currentLoadedList) {
    headerTitle.textContent = currentLoadedList.name;
  }
}

// --- WebSocket ---

function connectTerminalWs(): void {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  terminalWs = new WebSocket(`${protocol}//${location.host}/ws/terminal`);
  terminalWs.binaryType = 'arraybuffer';

  terminalWs.onmessage = (event) => {
    if (terminal) {
      if (event.data instanceof ArrayBuffer) {
        terminal.write(new Uint8Array(event.data));
      } else {
        terminal.write(event.data);
      }
    }
  };

  terminalWs.onclose = () => {
    terminal?.write('\r\n[Terminal connection closed]\r\n');
  };
}

function connectControlWs(): void {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  controlWs = new WebSocket(`${protocol}//${location.host}/ws/control`);

  controlWs.onmessage = (event) => {
    const msg: ServerMessage = JSON.parse(event.data);
    handleServerMessage(msg);
  };

  controlWs.onclose = () => {
    // Connection lost during execution
  };
}

function sendControl(msg: ClientMessage): void {
  if (controlWs?.readyState === WebSocket.OPEN) {
    controlWs.send(JSON.stringify(msg));
  }
}

// --- Server Message Handling ---

function handleServerMessage(msg: ServerMessage): void {
  switch (msg.type) {
    case 'connected':
      connectTerminalWs();
      // Upload current list and start execution
      if (currentLoadedList) {
        sendControl({ type: 'upload-commands', commands: currentLoadedList.content });
        sendControl({ type: 'start' });
      }
      break;

    case 'disconnected':
      terminalWs?.close();
      break;

    case 'state-update':
      renderState(msg.state);
      break;

    case 'log':
      addLogEntry(msg.entry);
      break;

    case 'prompt-confirm':
      showConfirmBar(msg.command, msg.comments, false);
      break;

    case 'prompt-password':
      showConfirmBar(msg.command, msg.comments, true);
      break;

    case 'command-complete':
      hideConfirmBar();
      break;

    case 'session-complete':
      hideConfirmBar();
      isWaitingForConfirm = false;
      addLogEntry({ timestamp: new Date().toISOString(), level: 'info', message: '=== Migration completed ===' });
      // Show Finish button
      btnFinish.classList.remove('hidden');
      btnAbort.classList.add('hidden');
      break;

    case 'error':
      addLogEntry({ timestamp: new Date().toISOString(), level: 'error', message: msg.message });
      break;
  }
}

// --- UI Updates ---

function renderState(state: SessionState): void {
  commandListEl.innerHTML = '';
  for (const cs of state.commands) {
    if (cs.command.type === 'empty') continue;

    const div = document.createElement('div');
    div.className = `cmd-item type-${cs.command.type} status-${cs.status}`;

    const lineNum = document.createElement('span');
    lineNum.className = 'line-num';
    lineNum.textContent = `${cs.command.lineNumber}`;
    div.appendChild(lineNum);

    const statusIcon = document.createElement('span');
    statusIcon.className = 'status-icon';
    if (cs.status === 'completed') statusIcon.textContent = '\u2713 ';
    else if (cs.status === 'executing') statusIcon.textContent = '\u25B6 ';
    else if (cs.status === 'confirming') statusIcon.textContent = '\u25CF ';
    else if (cs.status === 'skipped') statusIcon.textContent = '- ';
    else if (cs.status === 'failed') statusIcon.textContent = '\u2717 ';
    else statusIcon.textContent = '  ';
    div.appendChild(statusIcon);

    const text = document.createTextNode(
      cs.command.type === 'comment'
        ? `# ${cs.command.content}`
        : cs.command.type === 'password'
          ? '*****'
          : cs.command.content,
    );
    div.appendChild(text);
    commandListEl.appendChild(div);

    if (cs.status === 'confirming' || cs.status === 'executing') {
      div.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }
}

function showConfirmBar(command: ParsedCommand, comments: string[], isPassword: boolean): void {
  isWaitingForConfirm = true;
  isPasswordPrompt = isPassword;

  confirmBar.classList.remove('hidden');

  if (comments.length > 0) {
    const text = comments.join(' / ');
    confirmComments.textContent = text;
    mascotBubble.textContent = text;
    mascotBubble.classList.remove('hidden');
    tts.speak(comments.join('\u3002'));
  } else {
    confirmComments.textContent = '';
    mascotBubble.classList.add('hidden');
  }

  if (isPassword) {
    confirmCommand.textContent = 'Password input required';
    confirmPasswordInput.classList.remove('hidden');
    passwordField.value = '';
    passwordField.focus();
    btnConfirm.textContent = 'Confirm (Enter)';
    btnConfirm.disabled = false;
  } else {
    confirmCommand.textContent = `$ ${command.content}`;
    confirmPasswordInput.classList.add('hidden');
    btnConfirm.textContent = 'OK (Enter)';
    btnConfirm.disabled = false;
  }

  btnSkip.disabled = false;

  // Start hand gesture detection for non-password confirms
  if (handEnabled && !isPassword) {
    handDetector.start();
  }
}

function hideConfirmBar(): void {
  isWaitingForConfirm = false;
  isPasswordPrompt = false;
  confirmBar.classList.add('hidden');
  mascotBubble.classList.add('hidden');
  handDetector.stop();
}

function addLogEntry(entry: LogEntry): void {
  logEntries.push(entry);
  btnDownloadLog.disabled = false;

  const div = document.createElement('div');
  div.className = `log-entry level-${entry.level}`;

  const time = document.createElement('span');
  time.className = 'log-time';
  const d = new Date(entry.timestamp);
  time.textContent = `${d.toLocaleTimeString()}`;
  div.appendChild(time);

  div.appendChild(document.createTextNode(entry.message));
  logList.appendChild(div);
  logList.scrollTop = logList.scrollHeight;
}

// --- Command Preview ---

function parseCommandsForPreview(content: string): ParsedCommand[] {
  return content.split('\n').map((raw, i) => {
    const trimmed = raw.trim();
    if (trimmed === '') return { lineNumber: i + 1, type: 'empty' as const, raw, content: '' };
    if (trimmed.startsWith('#')) return { lineNumber: i + 1, type: 'comment' as const, raw, content: trimmed.slice(1).trim() };
    if (trimmed.startsWith('*****')) return { lineNumber: i + 1, type: 'password' as const, raw, content: '(password input)' };
    return { lineNumber: i + 1, type: 'command' as const, raw, content: trimmed };
  });
}

function renderCommandPreview(container: HTMLElement, commands: ParsedCommand[]): void {
  container.innerHTML = '';
  for (const cmd of commands) {
    if (cmd.type === 'empty') continue;
    const div = document.createElement('div');
    div.className = `cmd-item type-${cmd.type} status-pending`;

    const lineNum = document.createElement('span');
    lineNum.className = 'line-num';
    lineNum.textContent = `${cmd.lineNumber}`;
    div.appendChild(lineNum);

    const statusIcon = document.createElement('span');
    statusIcon.className = 'status-icon';
    statusIcon.textContent = '  ';
    div.appendChild(statusIcon);

    const text = document.createTextNode(
      cmd.type === 'comment' ? `# ${cmd.content}` : cmd.type === 'password' ? '*****' : cmd.content,
    );
    div.appendChild(text);
    container.appendChild(div);
  }
}

// --- Command List Management ---

async function renderListsView(): Promise<void> {
  const lists = await apiGetLists();
  listsContainer.innerHTML = '';

  if (lists.length === 0) {
    listsContainer.innerHTML = '<div class="lists-empty">No command lists yet. Click "New" to create one.</div>';
  } else {
    for (const item of lists) {
      const row = document.createElement('div');
      row.className = 'lists-panel-row';

      const info = document.createElement('div');
      info.className = 'list-info';
      info.addEventListener('click', async () => {
        const list = await apiGetList(item.id);
        openDetailView(list);
      });

      const name = document.createElement('span');
      name.className = 'list-name';
      name.textContent = item.name;
      info.appendChild(name);

      const date = document.createElement('span');
      date.className = 'list-date';
      date.textContent = new Date(item.updatedAt).toLocaleDateString();
      info.appendChild(date);

      row.appendChild(info);

      const btnMenu = document.createElement('button');
      btnMenu.type = 'button';
      btnMenu.textContent = '\u22EF';
      btnMenu.className = 'btn-context-menu';
      btnMenu.addEventListener('click', (e) => {
        e.stopPropagation();
        showContextMenu(item, btnMenu);
      });
      row.appendChild(btnMenu);

      listsContainer.appendChild(row);
    }
  }
}

function openDetailView(list: CommandList): void {
  currentLoadedList = list;
  isEditing = false;
  detailCommandList.classList.remove('hidden');
  detailEditor.classList.add('hidden');
  renderCommandPreview(detailCommandList, parseCommandsForPreview(list.content));
  showScreen('detail');
}

function enterEditMode(): void {
  if (!currentLoadedList) return;
  isEditing = true;
  detailCommandList.classList.add('hidden');
  detailEditor.classList.remove('hidden');
  detailEditor.value = currentLoadedList.content;
  detailEditor.focus();
  showScreen('detail'); // refresh header buttons
}

function exitEditMode(): void {
  isEditing = false;
  detailCommandList.classList.remove('hidden');
  detailEditor.classList.add('hidden');
  showScreen('detail'); // refresh header buttons
}

async function saveInlineEdit(): Promise<void> {
  if (!currentLoadedList) return;
  const content = detailEditor.value;
  const list = await apiUpdateList(currentLoadedList.id, currentLoadedList.name, content);
  currentLoadedList = list;
  renderCommandPreview(detailCommandList, parseCommandsForPreview(list.content));
  exitEditMode();
}

function showContextMenu(item: CommandListSummary, anchor: HTMLElement): void {
  document.querySelector('.context-menu')?.remove();

  const menu = document.createElement('div');
  menu.className = 'context-menu';

  const btnCopy = document.createElement('button');
  btnCopy.type = 'button';
  btnCopy.textContent = 'Copy';
  btnCopy.addEventListener('click', async () => {
    menu.remove();
    await apiCopyList(item.id, `${item.name} - Copy`);
    await renderListsView();
  });
  menu.appendChild(btnCopy);

  const btnDel = document.createElement('button');
  btnDel.type = 'button';
  btnDel.textContent = 'Delete';
  btnDel.className = 'danger';
  btnDel.addEventListener('click', async () => {
    menu.remove();
    if (confirm(`Delete "${item.name}"?`)) {
      await apiDeleteList(item.id);
      if (currentLoadedList?.id === item.id) {
        currentLoadedList = null;
        showScreen('lists');
      }
      await renderListsView();
    }
  });
  menu.appendChild(btnDel);

  const rect = anchor.getBoundingClientRect();
  menu.style.top = `${rect.bottom + 4}px`;
  menu.style.left = `${rect.left}px`;
  document.body.appendChild(menu);

  const close = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node)) {
      menu.remove();
      document.removeEventListener('click', close);
    }
  };
  setTimeout(() => document.addEventListener('click', close), 0);
}

// --- Command List Editor (New only) ---

function openNewListDialog(): void {
  editorTitle.textContent = 'New Command List';
  editorName.value = '';
  editorDialog.showModal();
  editorName.focus();
}

async function saveNewList(): Promise<void> {
  const name = editorName.value.trim();
  if (!name) {
    editorName.focus();
    return;
  }
  const list = await apiCreateList(name, '');
  editorDialog.close();
  openDetailView(list);
  enterEditMode();
}

// --- Connection Management ---

async function openConnectionSelectDialog(): Promise<void> {
  const connections = await apiGetConnections();
  connectionListContainer.innerHTML = '';

  if (connections.length === 0) {
    connectionListContainer.innerHTML = '<div class="lists-empty">No saved connections</div>';
  } else {
    for (const conn of connections) {
      const row = document.createElement('div');
      row.className = 'connection-row';

      const info = document.createElement('div');
      info.className = 'connection-info';
      info.addEventListener('click', () => {
        connectionSelectDialog.close();
        startExecution(conn.id);
      });

      const name = document.createElement('span');
      name.className = 'connection-name';
      name.textContent = conn.name;
      info.appendChild(name);

      const detail = document.createElement('span');
      detail.className = 'connection-detail';
      detail.textContent = conn.connectionType === 'local' ? 'Local Shell' : `${conn.username}@${conn.host}`;
      info.appendChild(detail);

      row.appendChild(info);

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.textContent = '\u00d7';
      btnDel.className = 'btn-list-delete';
      btnDel.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (confirm(`Delete connection "${conn.name}"?`)) {
          await apiDeleteConnection(conn.id);
          await openConnectionSelectDialog();
        }
      });
      row.appendChild(btnDel);

      connectionListContainer.appendChild(row);
    }
  }

  connectionSelectDialog.showModal();
}

function openConnectionEditDialog(conn?: SavedConnection): void {
  const setConnectionType = (type: 'ssh' | 'local') => {
    const radio = document.querySelector(`input[name="conn-type"][value="${type}"]`) as HTMLInputElement;
    if (radio) radio.checked = true;
    connSshFields.classList.toggle('hidden', type !== 'ssh');
    connLocalFields.classList.toggle('hidden', type !== 'local');
  };

  if (conn) {
    connectionEditTitle.textContent = 'Edit Connection';
    connName.value = conn.name;
    setConnectionType(conn.connectionType);
    connHost.value = conn.host;
    connPort.value = String(conn.port);
    connUsername.value = conn.username;
    const authRadio = document.querySelector(`input[name="conn-auth-method"][value="${conn.authMethod}"]`) as HTMLInputElement | null;
    if (authRadio) authRadio.checked = true;
    connKeyGroup.classList.toggle('hidden', conn.authMethod !== 'privateKey');
    connKey.value = conn.privateKey ?? '';
    connShellPath.value = conn.shellPath ?? '';
    connWorkingDir.value = conn.workingDir ?? '';
    connPromptPattern.value = conn.promptPattern ?? '';
    const skinRadio = document.querySelector(`input[name="conn-skin"][value="${conn.terminalSkin ?? ''}"]`) as HTMLInputElement | null;
    if (skinRadio) skinRadio.checked = true;
    editingConnectionId = conn.id;
  } else {
    connectionEditTitle.textContent = 'New Connection';
    connName.value = '';
    setConnectionType('ssh');
    connHost.value = '';
    connPort.value = '22';
    connUsername.value = '';
    (document.querySelector('input[name="conn-auth-method"][value="password"]') as HTMLInputElement).checked = true;
    connKeyGroup.classList.add('hidden');
    connKey.value = '';
    connShellPath.value = '';
    connWorkingDir.value = '';
    connPromptPattern.value = '';
    (document.querySelector('input[name="conn-skin"][value=""]') as HTMLInputElement).checked = true;
    editingConnectionId = null;
  }
  connectionEditDialog.showModal();
  connName.focus();
}

async function saveConnection(): Promise<void> {
  const name = connName.value.trim();
  if (!name) return;

  const connectionType = (document.querySelector('input[name="conn-type"]:checked') as HTMLInputElement).value as 'ssh' | 'local';

  if (connectionType === 'ssh') {
    const host = connHost.value.trim();
    const username = connUsername.value.trim();
    if (!host || !username) return;
  }

  const authMethod = (document.querySelector('input[name="conn-auth-method"]:checked') as HTMLInputElement).value as 'password' | 'privateKey';
  const data = {
    name,
    connectionType,
    host: connHost.value.trim(),
    port: parseInt(connPort.value, 10),
    username: connUsername.value.trim(),
    authMethod,
    privateKey: authMethod === 'privateKey' ? connKey.value : undefined,
    promptPattern: connPromptPattern.value || undefined,
    shellPath: connShellPath.value || undefined,
    workingDir: connWorkingDir.value || undefined,
    terminalSkin: (document.querySelector('input[name="conn-skin"]:checked') as HTMLInputElement).value || undefined,
  };

  if (editingConnectionId !== null) {
    await apiUpdateConnection(editingConnectionId, data);
  } else {
    await apiCreateConnection(data);
  }

  connectionEditDialog.close();
  await openConnectionSelectDialog();
}

// --- Execution ---

function startLocalShell(): void {
  const conn: SavedConnection = {
    id: 0,
    name: 'Local Shell',
    connectionType: 'local',
    host: '',
    port: 0,
    username: '',
    authMethod: 'password',
    createdAt: '',
    updatedAt: '',
  };
  connectWithConfig(conn);
}

async function startExecution(connectionId: number): Promise<void> {
  const conn = await apiGetConnection(connectionId);

  if (conn.connectionType === 'local') {
    // Local shell: no password needed
    connectWithConfig(conn);
    return;
  }

  if (conn.authMethod === 'password') {
    // Ask for password
    connectPassword.value = '';
    passwordDialog.showModal();
    connectPassword.focus();

    const doConnect = () => {
      passwordDialog.close();
      const password = connectPassword.value;
      connectWithConfig(conn, password);
    };

    // One-time handlers
    const submitHandler = () => {
      btnSubmitPassword.removeEventListener('click', submitHandler);
      btnCancelPassword.removeEventListener('click', cancelHandler);
      connectPassword.removeEventListener('keydown', keyHandler);
      doConnect();
    };
    const cancelHandler = () => {
      btnSubmitPassword.removeEventListener('click', submitHandler);
      btnCancelPassword.removeEventListener('click', cancelHandler);
      connectPassword.removeEventListener('keydown', keyHandler);
      passwordDialog.close();
    };
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitHandler();
      }
    };
    btnSubmitPassword.addEventListener('click', submitHandler);
    btnCancelPassword.addEventListener('click', cancelHandler);
    connectPassword.addEventListener('keydown', keyHandler);
  } else {
    connectWithConfig(conn);
  }
}

function connectWithConfig(conn: SavedConnection, password?: string): void {
  // Clear previous state
  logEntries.length = 0;
  logList.innerHTML = '';
  btnDownloadLog.disabled = true;
  hideConfirmBar();

  // Apply terminal skin
  terminalContainer.dataset.skin = conn.terminalSkin || '';

  // Initialize terminal if needed
  initTerminal();

  // Switch to execution screen
  showScreen('execution');
  headerTitle.textContent = `${currentLoadedList?.name ?? 'Running'} @ ${conn.name}`;

  // Fit terminal after screen switch
  setTimeout(() => fitAddon?.fit(), 50);

  // Connect
  const config: ConnectionConfig = {
    type: conn.connectionType,
    host: conn.host,
    port: conn.port,
    username: conn.username,
    authMethod: conn.authMethod,
    password,
    privateKey: conn.privateKey,
    promptPattern: conn.promptPattern,
    shellPath: conn.shellPath,
    workingDir: conn.workingDir,
  };

  connectControlWs();
  controlWs!.onopen = () => {
    sendControl({ type: 'connect', config });
  };
}

function finishExecution(): void {
  sendControl({ type: 'disconnect' });
  terminalWs?.close();
  controlWs?.close();
  terminalWs = null;
  controlWs = null;

  // Destroy terminal so a fresh one is created next time
  if (terminal) {
    terminal.dispose();
    terminal = null;
    fitAddon = null;
    terminalContainer.innerHTML = '';
  }

  showScreen('detail');
}

// --- Event Listeners ---

function setupEventListeners(): void {
  // Back button
  btnBack.addEventListener('click', async () => {
    if (currentScreen === 'detail' && isEditing) {
      exitEditMode();
    } else if (currentScreen === 'detail') {
      currentLoadedList = null;
      showScreen('lists');
      await renderListsView();
    } else if (currentScreen === 'execution') {
      // During execution, back = abort
      if (confirm('Abort and go back?')) {
        sendControl({ type: 'abort' });
        finishExecution();
      }
    }
  });

  // New list
  btnNewList.addEventListener('click', () => openNewListDialog());

  // Edit list (inline)
  btnEditList.addEventListener('click', () => enterEditMode());
  btnSaveList.addEventListener('click', () => saveInlineEdit());
  btnCancelEdit.addEventListener('click', () => exitEditMode());

  // Run
  btnRun.addEventListener('click', () => openConnectionSelectDialog());

  // Abort
  btnAbort.addEventListener('click', () => {
    if (confirm('Abort migration?')) {
      sendControl({ type: 'abort' });
      hideConfirmBar();
      btnFinish.classList.remove('hidden');
      btnAbort.classList.add('hidden');
    }
  });

  // Finish
  btnFinish.addEventListener('click', () => finishExecution());

  // Editor dialog (new list only)
  btnEditorCancel.addEventListener('click', () => editorDialog.close());
  btnEditorSave.addEventListener('click', () => saveNewList());

  // Connection select dialog
  btnCancelSelect.addEventListener('click', () => connectionSelectDialog.close());
  btnLocalShell.addEventListener('click', () => {
    connectionSelectDialog.close();
    startLocalShell();
  });
  btnNewConnection.addEventListener('click', () => {
    connectionSelectDialog.close();
    openConnectionEditDialog();
  });

  // Connection edit dialog
  btnCancelConnEdit.addEventListener('click', () => {
    connectionEditDialog.close();
    openConnectionSelectDialog();
  });
  btnSaveConnection.addEventListener('click', () => saveConnection());

  // Connection type toggle in connection edit
  document.querySelectorAll('input[name="conn-type"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      const type = (e.target as HTMLInputElement).value;
      connSshFields.classList.toggle('hidden', type !== 'ssh');
      connLocalFields.classList.toggle('hidden', type !== 'local');
    });
  });

  // Auth method toggle in connection edit
  document.querySelectorAll('input[name="conn-auth-method"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      const method = (e.target as HTMLInputElement).value;
      connKeyGroup.classList.toggle('hidden', method !== 'privateKey');
    });
  });

  // Confirm
  btnConfirm.addEventListener('click', () => {
    if (!isWaitingForConfirm) return;
    if (isPasswordPrompt) {
      sendControl({ type: 'confirm-with-password', password: passwordField.value });
    } else {
      sendControl({ type: 'confirm' });
      hideConfirmBar();
      terminal?.focus();
    }
    btnConfirm.disabled = true;
    btnSkip.disabled = true;
    isWaitingForConfirm = false;
  });

  // Skip
  btnSkip.addEventListener('click', () => {
    if (!isWaitingForConfirm) return;
    sendControl({ type: 'skip' });
    isWaitingForConfirm = false;
  });

  // TTS toggle
  btnTtsToggle.addEventListener('click', () => {
    const enabled = tts.toggle();
    btnTtsToggle.style.opacity = enabled ? '1' : '0.4';
  });

  // Hand gesture toggle
  btnHandToggle.addEventListener('click', async () => {
    if (!handEnabled) {
      try {
        await handDetector.init();
        // What the camera currently sees, for the operator (tooltip) and
        // for tests (data attribute).
        handDetector.onRecognized = (gesture) => {
          const label = gesture ? gesture.category : 'None';
          btnHandToggle.dataset.gesture = label;
          btnHandToggle.title = `Hand gesture: ${gesture ? `${label} (${gesture.score.toFixed(2)})` : 'no hand'}`;
        };
        handDetector.onThumbsUp = () => {
          if (isWaitingForConfirm && !isPasswordPrompt) {
            btnConfirm.click();
          }
        };
        handEnabled = true;
        btnHandToggle.style.opacity = '1';
        // A confirmation may already be waiting; watch for it right away.
        if (isWaitingForConfirm && !isPasswordPrompt) {
          handDetector.start();
        }
      } catch (err) {
        console.error('Hand gesture init failed:', err);
      }
    } else {
      handDetector.dispose();
      handEnabled = false;
      btnHandToggle.style.opacity = '0.4';
    }
  });
  btnHandToggle.style.opacity = '0.4';

  // Download log
  btnDownloadLog.addEventListener('click', () => {
    const text = logEntries
      .map((e) => `[${e.timestamp}] [${e.level.toUpperCase()}] ${e.message}`)
      .join('\n');
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `migration_${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    a.click();
    URL.revokeObjectURL(url);
  });

  // Keyboard shortcuts. While a confirmation is pending, Enter, S and Escape
  // mean confirm, skip and abort, and nothing else: the listener runs in the
  // capture phase and stops the event, so the terminal (which has focus after
  // every confirmation) does not also send the key to the shell. Otherwise one
  // keystroke would reach the server twice, and a late "\r" from the terminal
  // would run the next command, or an "s" would be typed in front of it.
  window.addEventListener('keydown', (e) => {
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      if (e.key === 'Enter' && active === passwordField && isWaitingForConfirm && isPasswordPrompt) {
        e.preventDefault();
        btnConfirm.click();
      }
      return;
    }

    if (!isWaitingForConfirm || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const action =
      e.key === 'Enter' ? btnConfirm :
      e.key === 's' || e.key === 'S' ? btnSkip :
      e.key === 'Escape' ? btnAbort :
      null;
    if (!action) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    action.click();
  }, { capture: true });
}

// Bootstrap
bootstrap().catch(console.error);

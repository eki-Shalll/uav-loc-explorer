const noteApi = 'https://api.github.com/repos/eki-Shalll/uav-loc-explorer/contents/notes.json';
const noteBranch = 'reading-notes';
const noteStateKey = 'citui.paperNotesSync.v1';
const noteTokenKey = 'citui.noteToken.v1';
const noteDialog = $('#noteDialog');
const noteText = $('#noteText');
let noteToken = sessionStorage.getItem(noteTokenKey) || '';
let noteState = JSON.parse(localStorage.getItem(noteStateKey) || 'null');
if (!noteState) {
  noteState = { remote: {}, pending: {} };
  for (const id of byId.keys()) {
    const text = localStorage.getItem('citui.paperNote.v1:' + id);
    if (text) noteState.pending[id] = { text, title: byId.get(id).title, updatedAt: new Date().toISOString() };
  }
  localStorage.setItem(noteStateKey, JSON.stringify(noteState));
}
let editingNoteId = null;
let noteOrigin = null;
let syncTimer = null;
let syncJob = null;
let refreshingNotes = false;
let noteRevision = 0;
let noteStatus = noteToken ? 'syncReady' : 'syncLocal';
let noteStatusDetail = '';

function getNote(id) {
  return (noteState.pending[id] || noteState.remote[id])?.text || '';
}

function noteContent(id) {
  const note = getNote(id);
  return `${note ? `<p class="note-preview">${esc(note)}</p>` : ''}<button type="button" class="note-trigger${note ? ' has-note' : ''}" data-note-id="${esc(id)}"><span aria-hidden="true">✎</span>${t(note ? 'editNote' : 'addNote')}</button>`;
}

function notePanel(id) {
  return `<div class="paper-note" data-note-panel="${esc(id)}">${noteContent(id)}</div>`;
}

function renderNextReads() {
  const list = $('#nextList');
  const scrollTop = list.scrollTop;
  list.innerHTML = D.nextReads.map(r => {
    const cluster = byId.get(r.id)?.cluster ?? r.cluster;
    return `<article class="next-paper"><button class="paper" data-focus="${esc(r.id)}"><span>${t('rank')} ${r.rank} · C${cluster} · ${r.total_links} ${t('edges')}</span>${esc(r.title)}</button>${notePanel(r.id)}</article>`;
  }).join('');
  list.scrollTop = scrollTop;
  renderNoteStatus();
}

function renderNoteStatus() {
  const statusText = t(noteStatus) + noteStatusDetail;
  $('#noteSyncStatus').textContent = statusText;
  $('#noteHint').textContent = statusText;
  for (const button of document.querySelectorAll('[data-connect-notes]')) {
    button.textContent = t(noteToken ? 'syncSettings' : 'syncConnect');
  }
}

function setNoteStatus(status, detail = '') {
  noteStatus = status;
  noteStatusDetail = detail;
  renderNoteStatus();
}

function renderNotePanels() {
  for (const panel of document.querySelectorAll('[data-note-panel]')) {
    panel.innerHTML = noteContent(panel.dataset.notePanel);
  }
}

function persistNotes() {
  localStorage.setItem(noteStateKey, JSON.stringify(noteState));
  renderNotePanels();
}

async function noteRequest(method, body, token = noteToken) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(noteApi + '?ref=' + noteBranch, {
    method, headers, cache: 'no-store', signal: AbortSignal.timeout(15000),
    body: body ? JSON.stringify(body) : undefined
  });
  if (!response.ok) {
    const error = new Error('GitHub HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function fetchRemoteNotes(token = noteToken) {
  const file = await noteRequest('GET', undefined, token);
  const bytes = Uint8Array.from(atob(file.content.replace(/\s/g, '')), c => c.charCodeAt(0));
  const data = JSON.parse(new TextDecoder().decode(bytes));
  if (data.version !== 1 || !data.notes || typeof data.notes !== 'object' || Array.isArray(data.notes)) {
    throw new Error('Invalid GitHub notes.json');
  }
  return { sha: file.sha, data };
}

async function refreshNotes() {
  if (syncJob || refreshingNotes || document.hidden) return;
  refreshingNotes = true;
  const revision = noteRevision;
  try {
    const { data } = await fetchRemoteNotes();
    if (revision !== noteRevision || syncJob) return;
    noteState.remote = data.notes;
    persistNotes();
    if (noteDialog.open && !noteState.pending[editingNoteId]) noteText.value = getNote(editingNoteId);
    setNoteStatus(noteToken ? (Object.keys(noteState.pending).length ? 'syncPending' : 'syncDone') : 'syncLocal');
  } catch (error) {
    console.error(error);
    setNoteStatus('syncReadError', error.status ? ` (${error.status})` : '');
  } finally {
    refreshingNotes = false;
  }
}

function scheduleNoteSync() {
  clearTimeout(syncTimer);
  if (noteToken) syncTimer = setTimeout(syncNotes, 2000);
}

function queueNote(value) {
  const text = value.trim();
  if (text === getNote(editingNoteId)) return;
  noteState.pending[editingNoteId] = {
    text, title: byId.get(editingNoteId)?.title || $('#notePaperTitle').textContent,
    updatedAt: new Date().toISOString()
  };
  persistNotes();
  $('#noteRemove').hidden = !text;
  setNoteStatus(noteToken ? 'syncPending' : 'syncLocal');
  scheduleNoteSync();
}

function syncNotes() {
  if (syncJob) return syncJob;
  if (!noteToken || !Object.keys(noteState.pending).length) return Promise.resolve(true);
  syncJob = writePendingNotes().finally(() => { syncJob = null; });
  return syncJob;
}

async function writePendingNotes() {
  const batch = Object.entries(noteState.pending);
  const token = noteToken;
  noteRevision++;
  setNoteStatus('syncWriting');
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { sha, data } = await fetchRemoteNotes(token);
      for (const [id, note] of batch) {
        if (note.text) data.notes[id] = note;
        else delete data.notes[id];
      }
      const content = btoa(Array.from(new TextEncoder().encode(JSON.stringify(data, null, 2) + '\n'), b => String.fromCharCode(b)).join(''));
      try {
        await noteRequest('PUT', { branch: noteBranch, sha, content, message: 'Update reading notes' }, token);
      } catch (error) {
        if (error.status === 409 && attempt < 2) continue;
        throw error;
      }
      noteState.remote = data.notes;
      for (const [id, note] of batch) {
        if (noteState.pending[id] === note) delete noteState.pending[id];
      }
      persistNotes();
      const pending = Object.keys(noteState.pending).length > 0;
      setNoteStatus(pending ? 'syncPending' : 'syncDone');
      if (pending) scheduleNoteSync();
      return true;
    }
  } catch (error) {
    console.error(error);
    setNoteStatus('syncWriteError', error.status ? ` (${error.status})` : '');
    return false;
  }
}

function openNote(id, origin) {
  editingNoteId = id;
  noteOrigin = origin.closest('[data-note-panel]');
  $('#noteHeading').textContent = t('noteHeading');
  $('#notePaperTitle').textContent = byId.get(id)?.title || D.nextReads.find(r => r.id === id)?.title || '';
  noteText.value = getNote(id);
  noteText.placeholder = t('notePlaceholder');
  $('#noteSave').textContent = t('noteSave');
  $('#noteCancel').textContent = t('noteCancel');
  $('#noteRemove').textContent = t('noteRemove');
  $('#noteRemove').hidden = !getNote(id);
  $('#noteError').hidden = true;
  renderNoteStatus();
  noteDialog.showModal();
  noteText.focus();
}

async function saveNote(value) {
  noteText.disabled = true;
  $('#noteSave').disabled = true;
  $('#noteRemove').disabled = true;
  try {
    queueNote(value);
    clearTimeout(syncTimer);
    while (noteToken && noteState.pending[editingNoteId]) {
      if (!await syncNotes()) return;
    }
    noteDialog.close();
    noteOrigin?.querySelector('button').focus({ preventScroll: true });
  } catch (error) {
    console.error(error);
    $('#noteError').textContent = t('noteError');
    $('#noteError').hidden = false;
  } finally {
    noteText.disabled = false;
    $('#noteSave').disabled = false;
    $('#noteRemove').disabled = false;
  }
}

function openNoteConnection() {
  $('#noteConnectionHeading').textContent = t('syncConnect');
  $('#noteConnectionInfo').textContent = t('syncInfo');
  $('#noteTokenHelp').textContent = t('syncTokenHelp');
  $('#noteTokenLabel').textContent = t('syncTokenLabel');
  $('#noteToken').value = '';
  $('#noteToken').required = !noteToken;
  $('#noteTokenSession').textContent = t('syncTokenSession');
  $('#noteConnectionSave').textContent = t('syncConnect');
  $('#noteConnectionClose').textContent = t('syncClose');
  $('#noteDisconnect').textContent = t('syncDisconnect');
  $('#noteDisconnect').hidden = !noteToken;
  $('#noteConnectionError').hidden = true;
  $('#noteConnection').showModal();
}

noteText.addEventListener('input', () => {
  try { queueNote(noteText.value); }
  catch (error) {
    console.error(error);
    $('#noteError').textContent = t('noteError');
    $('#noteError').hidden = false;
  }
});
$('#noteForm').addEventListener('submit', e => { e.preventDefault(); saveNote(noteText.value); });
$('#noteRemove').addEventListener('click', () => { noteText.value = ''; saveNote(''); });
$('#noteCancel').addEventListener('click', () => noteDialog.close());
document.addEventListener('click', e => {
  const button = e.target.closest('[data-note-id]');
  if (button) openNote(button.dataset.noteId, button);
  if (e.target.closest('[data-connect-notes]')) openNoteConnection();
});
$('#noteConnectionForm').addEventListener('submit', async e => {
  e.preventDefault();
  const token = $('#noteToken').value.trim() || noteToken;
  $('#noteConnectionSave').disabled = true;
  try {
    await fetchRemoteNotes(token);
    sessionStorage.setItem(noteTokenKey, token);
    noteToken = token;
    $('#noteToken').value = '';
    if (!await syncNotes()) throw new Error('GitHub sync failed');
    await refreshNotes();
    $('#noteConnection').close();
  } catch (error) {
    console.error(error);
    $('#noteConnectionError').textContent = t('syncConnectError');
    $('#noteConnectionError').hidden = false;
  } finally {
    $('#noteConnectionSave').disabled = false;
  }
});
$('#noteDisconnect').addEventListener('click', () => {
  clearTimeout(syncTimer);
  sessionStorage.removeItem(noteTokenKey);
  noteToken = '';
  setNoteStatus('syncLocal');
  $('#noteConnection').close();
});
$('#noteConnectionClose').addEventListener('click', () => $('#noteConnection').close());
window.addEventListener('online', () => { if (noteToken) syncNotes(); else refreshNotes(); });
window.addEventListener('focus', () => { if (noteToken) refreshNotes(); });
setInterval(() => { if (noteToken) refreshNotes(); }, 30000);
refreshNotes();
if (noteToken) scheduleNoteSync();

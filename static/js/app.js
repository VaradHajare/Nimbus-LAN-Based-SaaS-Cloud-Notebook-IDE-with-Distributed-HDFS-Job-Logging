marked.use({ gfm: true, breaks: true });

const CM_MODES = {
    python: 'python',
    cpp: 'text/x-c++src',
    java: 'text/x-java',
    sql: 'text/x-sql'
};

const state = {
    authConfig: null,
    currentUser: null,
    historyFilter: 'all',
    jobsById: {},
    modalJob: null,
    heartbeatTimer: null,
    authBannerTimer: null,
    localAuthMode: 'signup',
};

const cellRegistry = {};
let cellOrder = [];
let cellSerial = 0;
let globalExecN = 0;

document.addEventListener('DOMContentLoaded', async () => {
    bindStaticEvents();
    addCodeCell();
    await bootstrapAuth();
});

function bindStaticEvents() {
    document.getElementById('add-code-btn').addEventListener('click', () => addCodeCell());
    document.getElementById('add-text-btn').addEventListener('click', () => addTextCell());

    document.getElementById('filter-all').addEventListener('click', () => {
        state.historyFilter = 'all';
        document.getElementById('filter-all').classList.add('active');
        document.getElementById('filter-mine').classList.remove('active');
        loadHistory();
    });
    document.getElementById('filter-mine').addEventListener('click', () => {
        state.historyFilter = 'mine';
        document.getElementById('filter-mine').classList.add('active');
        document.getElementById('filter-all').classList.remove('active');
        loadHistory();
    });

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => activateTab(btn.dataset.tab));
    });

    document.getElementById('refresh-history').addEventListener('click', loadHistory);
    document.getElementById('refresh-my-sessions').addEventListener('click', loadMySessions);
    document.getElementById('refresh-admin-sessions').addEventListener('click', loadAdminSessions);
    document.getElementById('logout-btn').addEventListener('click', logout);
    document.getElementById('google-config-form').addEventListener('submit', saveGoogleConfig);
    document.getElementById('local-auth-form').addEventListener('submit', handleLocalAuth);
    document.getElementById('local-mode-signup').addEventListener('click', () => setLocalAuthMode('signup'));
    document.getElementById('local-mode-login').addEventListener('click', () => setLocalAuthMode('login'));

    document.getElementById('clear-history-btn').addEventListener('click', async () => {
        if (!confirm('Clear all job history? This cannot be undone.')) return;
        await fetchJson('/api/history', { method: 'DELETE' }, true);
        state.jobsById = {};
        await loadHistory();
    });

    document.getElementById('admin-login-form').addEventListener('submit', handleAdminLogin);

    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeJobModal();
    });
}

async function bootstrapAuth() {
    try {
        state.authConfig = await fetchJson('/api/auth/config');
        const sessionInfo = await fetchJson('/api/auth/session');
        applyAuthState(sessionInfo);
        if (!sessionInfo.authenticated) {
            renderAuthOverlay();
        }
    } catch (error) {
        showAuthMessage('google-auth-msg', `Auth bootstrap failed: ${error.message}`);
        showAuthOverlay(true);
    }
}

function applyAuthState(sessionInfo) {
    state.currentUser = sessionInfo.authenticated ? sessionInfo.user : null;
    updateNavbar();
    updateAuthBanner();
    configureRoleViews();

    if (state.currentUser) {
        showAuthOverlay(false);
        startHeartbeat();
        loadHistory();
        loadMySessions();
        if (state.currentUser.role === 'admin') {
            loadAdminAuthConfig();
            loadAdminSessions();
        }
    } else {
        stopHeartbeat();
        showAuthOverlay(true);
        clearProtectedPanels();
    }
}

function renderAuthOverlay() {
    const {
        google_enabled: googleEnabled,
        google_client_id: clientId,
        local_auth_enabled: localAuthEnabled,
        admin_username: adminUsername
    } = state.authConfig || {};
    document.getElementById('admin-username').value = adminUsername || 'admin';
    hideAuthMessage('google-auth-msg');
    document.getElementById('local-auth-btn').disabled = !localAuthEnabled;
    setLocalAuthMode(state.localAuthMode);

    if (!googleEnabled || !clientId) {
        document.getElementById('google-login-slot').innerHTML = '';
        if (!localAuthEnabled) {
            showAuthMessage('google-auth-msg', 'Google sign-in is not configured yet. Sign in as admin to save a Google OAuth client ID.');
        }
    } else {
        const bootGoogle = () => {
            if (!window.google?.accounts?.id) {
                setTimeout(bootGoogle, 200);
                return;
            }

            const slot = document.getElementById('google-login-slot');
            slot.innerHTML = '';
            window.google.accounts.id.initialize({
                client_id: clientId,
                callback: handleGoogleCredentialResponse,
            });
            window.google.accounts.id.renderButton(slot, {
                theme: 'outline',
                size: 'large',
                shape: 'pill',
                text: 'signin_with',
                width: 260,
            });
        };

        bootGoogle();
    }

    if (!localAuthEnabled) {
        showAuthMessage('google-auth-msg', 'Local sign-in is unavailable right now.');
    }
}

async function handleGoogleCredentialResponse(response) {
    try {
        const payload = await fetchJson('/api/auth/google', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ credential: response.credential }),
        });
        applyAuthState(payload);
    } catch (error) {
        showAuthMessage('google-auth-msg', error.message);
    }
}

window.handleGoogleCredentialResponse = handleGoogleCredentialResponse;

async function handleAdminLogin(event) {
    event.preventDefault();
    const username = document.getElementById('admin-username').value.trim();
    const password = document.getElementById('admin-password').value;

    try {
        const payload = await fetchJson('/api/auth/admin/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password }),
        });
        document.getElementById('admin-password').value = '';
        hideAuthMessage('admin-auth-msg');
        applyAuthState(payload);
    } catch (error) {
        showAuthMessage('admin-auth-msg', error.message);
    }
}

function setLocalAuthMode(mode) {
    state.localAuthMode = mode;
    const isSignup = mode === 'signup';
    document.getElementById('local-mode-signup').classList.toggle('active', isSignup);
    document.getElementById('local-mode-login').classList.toggle('active', !isSignup);
    document.getElementById('local-name-group').classList.toggle('hidden', !isSignup);
    document.getElementById('local-auth-btn').textContent = isSignup ? 'Create Account' : 'Log In';
    document.getElementById('local-password').setAttribute('autocomplete', isSignup ? 'new-password' : 'current-password');
}

async function handleLocalAuth(event) {
    event.preventDefault();
    const name = document.getElementById('local-name').value.trim();
    const email = document.getElementById('local-email').value.trim().toLowerCase();
    const password = document.getElementById('local-password').value;
    const isSignup = state.localAuthMode === 'signup';
    try {
        const payload = await fetchJson(isSignup ? '/api/auth/local/signup' : '/api/auth/local/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, email, password }),
        });
        document.getElementById('local-password').value = '';
        applyAuthState(payload);
    } catch (error) {
        showAuthMessage('google-auth-msg', error.message);
    }
}

async function logout() {
    try {
        await fetchJson('/api/auth/logout', { method: 'POST' }, true);
    } finally {
        applyAuthState({ authenticated: false });
        renderAuthOverlay();
    }
}

function startHeartbeat() {
    stopHeartbeat();
    state.heartbeatTimer = setInterval(() => {
        if (!state.currentUser) return;
        fetchJson('/api/auth/heartbeat', { method: 'POST' }, true).catch(() => {
            applyAuthState({ authenticated: false });
            renderAuthOverlay();
        });
    }, 60000);
}

function stopHeartbeat() {
    if (state.heartbeatTimer) {
        clearInterval(state.heartbeatTimer);
        state.heartbeatTimer = null;
    }
}

function updateNavbar() {
    const pill = document.getElementById('session-pill');
    const avatar = document.getElementById('session-avatar');
    if (!state.currentUser) {
        pill.classList.add('hidden');
        return;
    }

    document.getElementById('session-name').textContent = state.currentUser.name || state.currentUser.email || 'Authenticated user';
    document.getElementById('session-role').textContent = state.currentUser.role === 'admin'
        ? 'Admin session'
        : state.currentUser.email || 'Google session';

    if (state.currentUser.picture) {
        avatar.src = state.currentUser.picture;
        avatar.alt = state.currentUser.name || 'Profile photo';
        avatar.classList.remove('hidden');
    } else {
        avatar.classList.add('hidden');
    }

    pill.classList.remove('hidden');
}

function updateAuthBanner() {
    const banner = document.getElementById('auth-banner');
    if (state.authBannerTimer) {
        clearTimeout(state.authBannerTimer);
        state.authBannerTimer = null;
    }
    if (!state.currentUser) {
        banner.classList.add('hidden');
        banner.textContent = '';
        return;
    }
    banner.textContent = state.currentUser.role === 'admin'
        ? `Admin session active for ${state.currentUser.name}. You can inspect and revoke live user sessions.`
        : `Signed in as ${state.currentUser.name}${state.currentUser.email ? ` (${state.currentUser.email})` : ''}.`;
    banner.classList.remove('hidden');
    state.authBannerTimer = setTimeout(() => {
        banner.classList.add('hidden');
        state.authBannerTimer = null;
    }, 4000);
}

function configureRoleViews() {
    const isAdmin = state.currentUser?.role === 'admin';
    document.getElementById('admin-tab-btn').classList.toggle('hidden', !isAdmin);
    document.getElementById('clear-history-btn').classList.toggle('hidden', !isAdmin);
    if (!isAdmin && document.querySelector('.tab-btn.active')?.dataset.tab === 'admin') {
        activateTab('history');
    }
}

async function loadAdminAuthConfig() {
    const statusEl = document.getElementById('google-config-status');
    const inputEl = document.getElementById('google-client-id');
    const formBtn = document.getElementById('save-google-config-btn');

    if (state.currentUser?.role !== 'admin') {
        statusEl.textContent = '';
        inputEl.value = '';
        formBtn.disabled = false;
        return;
    }

    try {
        const config = await fetchJson('/api/admin/auth-config', {}, true);
        statusEl.textContent = config.google_enabled
            ? `Google sign-in is enabled (${config.source === 'env' ? 'environment' : 'saved config'}).`
            : 'Google sign-in is currently disabled.';
        inputEl.value = config.google_client_id || '';
        formBtn.disabled = config.source === 'env';
        if (config.source === 'env') {
            showAuthMessage('google-config-msg', 'Google client ID is managed by the server environment and cannot be edited here.');
        } else {
            hideAuthMessage('google-config-msg');
        }
    } catch (error) {
        statusEl.textContent = 'Could not load Google auth settings.';
        showAuthMessage('google-config-msg', error.message);
    }
}

async function saveGoogleConfig(event) {
    event.preventDefault();
    if (state.currentUser?.role !== 'admin') return;

    const googleClientId = document.getElementById('google-client-id').value.trim();
    try {
        const payload = await fetchJson('/api/admin/auth-config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ google_client_id: googleClientId }),
        }, true);
        state.authConfig = {
            ...(state.authConfig || {}),
            google_enabled: payload.google_enabled,
            google_client_id: payload.google_client_id,
        };
        hideAuthMessage('google-config-msg');
        await loadAdminAuthConfig();
        renderAuthOverlay();
    } catch (error) {
        showAuthMessage('google-config-msg', error.message);
    }
}

function showAuthOverlay(visible) {
    document.getElementById('auth-overlay').classList.toggle('hidden', !visible);
}

function clearProtectedPanels() {
    document.getElementById('job-status').textContent = '';
    document.getElementById('history-list').innerHTML = '<p class="side-msg">Authentication required.</p>';
    document.getElementById('history-count').textContent = '';
    document.getElementById('my-sessions-list').innerHTML = '<p class="side-msg">Authentication required.</p>';
    document.getElementById('admin-sessions-list').innerHTML = '<p class="side-msg">Admin login required.</p>';
    state.jobsById = {};
}

function activateTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-content').forEach(content => {
        content.classList.toggle('hidden', content.id !== `tab-${tabName}`);
    });
}

function showAuthMessage(id, message) {
    const el = document.getElementById(id);
    el.textContent = message;
    el.classList.remove('hidden');
}

function hideAuthMessage(id) {
    document.getElementById(id).classList.add('hidden');
}

function currentUserName() {
    return state.currentUser?.name || state.currentUser?.email || 'Authenticated user';
}

function currentUserId() {
    return state.currentUser?.user_id || '';
}

function addCodeCell(lang = 'python', code = '', inputText = '', outputText = '', errorText = '') {
    return addCell(lang, code, inputText, outputText, errorText);
}

function addCell(lang = 'python', code = '', inputText = '', outputText = '', errorText = '') {
    const id = `c${++cellSerial}`;
    const wrapper = document.createElement('div');
    wrapper.className = 'cell-wrapper';
    wrapper.dataset.cellid = id;
    wrapper.innerHTML = `
        <div class="nb-cell">
            <div class="cell-gutter">
                <span class="exec-count" id="ec-${id}"></span>
            </div>
            <div class="cell-body">
                <div class="cell-toolbar">
                    <select class="lang-select" id="ls-${id}">
                        <option value="python">Python</option>
                        <option value="cpp">C++</option>
                        <option value="java">Java</option>
                        <option value="sql">SQL</option>
                    </select>
                    <div class="cell-actions">
                        <button class="run-btn cell-run-btn" data-cell="${id}">&#9654; Run</button>
                        <button class="cell-del-btn" data-cell="${id}" title="Delete cell">&#128465;</button>
                    </div>
                </div>
                <textarea class="cell-editor" id="ta-${id}"></textarea>
                <div class="cell-input-panel hidden" id="sip-${id}">
                    <label class="cell-input-label" for="stdin-${id}">Program Input (stdin)</label>
                    <textarea class="cell-input" id="stdin-${id}" rows="3"
                              placeholder="Pre-fill stdin for C++ / Java programs."></textarea>
                </div>
            </div>
        </div>
        <div class="cell-output hidden" id="out-${id}">
            <div class="cell-gutter output-gutter">
                <span class="exec-time" id="et-${id}"></span>
            </div>
            <div class="output-body">
                <div class="output-topbar">
                    <span class="output-label">Output</span>
                    <button class="copy-btn" data-cell="${id}">&#10064; Copy</button>
                </div>
                <pre class="output-box" id="ob-${id}"></pre>
                <div class="interactive-input-row hidden" id="ria-${id}">
                    <span class="interactive-input-gutter">In</span>
                    <input type="text" id="rif-${id}" class="interactive-input-field"
                           autocomplete="off" spellcheck="false"
                           placeholder="Type input and press Enter...">
                    <button class="interactive-submit-btn" id="risb-${id}">&#9166;</button>
                </div>
                <pre class="error-box hidden" id="eb-${id}"></pre>
            </div>
        </div>
    `;

    document.getElementById('notebook-cells').appendChild(wrapper);

    const cm = CodeMirror.fromTextArea(document.getElementById(`ta-${id}`), {
        mode: CM_MODES[lang],
        theme: 'dracula',
        lineNumbers: true,
        indentUnit: 4,
        tabSize: 4,
        indentWithTabs: false,
        lineWrapping: true,
        extraKeys: {
            'Ctrl-Enter': () => runCell(id),
            'Cmd-Enter': () => runCell(id),
        }
    });
    cm.setValue(code);

    const sel = document.getElementById(`ls-${id}`);
    sel.value = lang;
    sel.addEventListener('change', () => {
        cellRegistry[id].lang = sel.value;
        cm.setOption('mode', CM_MODES[sel.value]);
        updateCellInputMode(id, sel.value);
    });

    updateCellInputMode(id, lang);
    if (inputText && (lang === 'cpp' || lang === 'java')) {
        document.getElementById(`stdin-${id}`).value = inputText;
        document.getElementById(`sip-${id}`).classList.remove('hidden');
    }

    wrapper.querySelector('.interactive-submit-btn').addEventListener('click', () => submitCellInput(id));
    document.getElementById(`rif-${id}`).addEventListener('keydown', event => {
        if (event.key === 'Enter') submitCellInput(id);
    });

    wrapper.querySelector('.cell-run-btn').addEventListener('click', () => runCell(id));
    wrapper.querySelector('.cell-del-btn').addEventListener('click', () => deleteCell(id));
    wrapper.querySelector('.copy-btn').addEventListener('click', () => copyCellOutput(id, wrapper));

    cellRegistry[id] = { id, lang, editor: cm };
    cellOrder.push(id);

    if (outputText || errorText) showCellOutput(id, outputText, errorText);

    syncDeleteButtons();
    wrapper.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
}

function copyCellOutput(id, wrapper) {
    const text = document.getElementById(`ob-${id}`).textContent;
    if (!text || text === '(no output)') return;
    navigator.clipboard.writeText(text).then(() => {
        const btn = wrapper.querySelector('.copy-btn');
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.innerHTML = '&#10064; Copy'; }, 1500);
    });
}

function deleteCell(id) {
    if (cellOrder.length <= 1) return;
    document.querySelector(`[data-cellid="${id}"]`).remove();
    delete cellRegistry[id];
    cellOrder = cellOrder.filter(cellId => cellId !== id);
    syncDeleteButtons();
}

function syncDeleteButtons() {
    const hide = cellOrder.length <= 1;
    document.querySelectorAll('.cell-del-btn').forEach(button => {
        button.style.visibility = hide ? 'hidden' : 'visible';
    });
}

function addTextCell(content = '') {
    const id = `c${++cellSerial}`;
    const wrapper = document.createElement('div');
    wrapper.className = 'cell-wrapper';
    wrapper.dataset.cellid = id;
    wrapper.dataset.celltype = 'text';
    wrapper.innerHTML = `
        <div class="nb-cell">
            <div class="cell-gutter text-gutter">
                <span class="text-gutter-icon">M&#8595;</span>
            </div>
            <div class="cell-body">
                <div class="cell-toolbar text-toolbar">
                    <span class="text-cell-label">Markdown</span>
                    <div class="cell-actions">
                        <button class="text-toggle-btn" id="ttb-${id}">&#128065; Preview</button>
                        <button class="cell-del-btn" data-cell="${id}">&#128465;</button>
                    </div>
                </div>
                <div class="text-edit-area" id="tea-${id}">
                    <textarea class="text-editor" id="ta-${id}"
                              placeholder="Write Markdown here...&#10;&#10;# Heading&#10;**bold**, *italic*, \`code\`&#10;- list item"></textarea>
                </div>
                <div class="text-preview-area hidden" id="tpa-${id}">
                    <div class="markdown-body" id="md-${id}"></div>
                </div>
            </div>
        </div>`;

    document.getElementById('notebook-cells').appendChild(wrapper);
    if (content) document.getElementById(`ta-${id}`).value = content;

    document.getElementById(`ttb-${id}`).addEventListener('click', () => {
        const editing = !document.getElementById(`tea-${id}`).classList.contains('hidden');
        setTextMode(id, editing ? 'preview' : 'edit');
    });
    document.getElementById(`tpa-${id}`).addEventListener('dblclick', () => setTextMode(id, 'edit'));
    wrapper.querySelector('.cell-del-btn').addEventListener('click', () => deleteCell(id));

    cellRegistry[id] = { id, type: 'text' };
    cellOrder.push(id);
    syncDeleteButtons();
    wrapper.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
}

function setTextMode(id, mode) {
    const editArea = document.getElementById(`tea-${id}`);
    const previewArea = document.getElementById(`tpa-${id}`);
    const toggleBtn = document.getElementById(`ttb-${id}`);
    const textArea = document.getElementById(`ta-${id}`);
    const preview = document.getElementById(`md-${id}`);

    if (mode === 'preview') {
        const raw = textArea.value.trim();
        preview.innerHTML = raw
            ? marked.parse(raw)
            : '<p style="color:var(--text-muted);font-style:italic">Empty notebook note.</p>';
        editArea.classList.add('hidden');
        previewArea.classList.remove('hidden');
        toggleBtn.innerHTML = '&#9998; Edit';
    } else {
        editArea.classList.remove('hidden');
        previewArea.classList.add('hidden');
        toggleBtn.innerHTML = '&#128065; Preview';
        textArea.focus();
    }
}

async function runCell(id) {
    if (!state.currentUser) {
        showAuthOverlay(true);
        return;
    }

    const cell = cellRegistry[id];
    if (!cell) return;

    const code = cell.editor.getValue().trim();
    if (!code) return;

    const runBtn = document.querySelector(`[data-cellid="${id}"] .cell-run-btn`);
    const statusEl = document.getElementById('job-status');
    runBtn.disabled = true;
    runBtn.innerHTML = '&#9203;';
    statusEl.textContent = 'Submitting...';

    const stdin = (cell.lang === 'cpp' || cell.lang === 'java')
        ? (document.getElementById(`stdin-${id}`)?.value || '')
        : '';

    const outWrapper = document.getElementById(`out-${id}`);
    const outBox = document.getElementById(`ob-${id}`);
    const errBox = document.getElementById(`eb-${id}`);
    outWrapper.classList.remove('hidden');
    outBox.textContent = '';
    errBox.textContent = '';
    errBox.classList.add('hidden');
    document.getElementById(`ec-${id}`).textContent = '';
    document.getElementById(`et-${id}`).textContent = '';
    hideCellInteractiveInput(id);

    const startTime = Date.now();
    try {
        const payload = await fetchJson('/api/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ language: cell.lang, code, stdin }),
        });
        const jobId = payload.job_id;
        statusEl.textContent = `#${jobId} running...`;

        let waitingShown = false;
        while (true) {
            await sleep(250);
            const job = await fetchJson(`/api/status/${jobId}`, {}, true);
            const partial = job.partial_output || job.output || '';
            if (partial) outBox.textContent = partial;

            if (job.waiting_for_input && !waitingShown) {
                waitingShown = true;
                showCellInteractiveInput(id, jobId);
                statusEl.textContent = `#${jobId} waiting for input...`;
                await waitForCellInput(id);
                waitingShown = false;
                statusEl.textContent = `#${jobId} running...`;
            } else if (job.status === 'done') {
                const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
                globalExecN += 1;
                document.getElementById(`ec-${id}`).textContent = `[${globalExecN}]`;
                document.getElementById(`et-${id}`).textContent = `${elapsed}s`;
                statusEl.textContent = `#${jobId} done`;
                hideCellInteractiveInput(id);
                showCellOutput(id, job.output, job.error);
                await loadHistory();
                return;
            }
        }
    } catch (error) {
        hideCellInteractiveInput(id);
        showCellOutput(id, '', `Request failed: ${error.message}`);
        statusEl.textContent = 'Execution failed';
    } finally {
        runBtn.disabled = false;
        runBtn.innerHTML = '&#9654; Run';
    }
}

function showCellInteractiveInput(id, jobId) {
    const row = document.getElementById(`ria-${id}`);
    row.dataset.jobid = jobId;
    row.classList.remove('hidden');
    document.getElementById(`rif-${id}`).focus();
}

function hideCellInteractiveInput(id) {
    const row = document.getElementById(`ria-${id}`);
    if (row) row.classList.add('hidden');
}

function waitForCellInput(id) {
    return new Promise(resolve => {
        cellRegistry[id]._inputResolve = resolve;
    });
}

function submitCellInput(id) {
    const row = document.getElementById(`ria-${id}`);
    const field = document.getElementById(`rif-${id}`);
    const jobId = row?.dataset.jobid;
    if (!jobId) return;

    const value = field.value;
    field.value = '';
    hideCellInteractiveInput(id);

    fetchJson(`/api/input/${jobId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: value }),
    }, true).finally(() => {
        if (cellRegistry[id]?._inputResolve) {
            cellRegistry[id]._inputResolve();
            delete cellRegistry[id]._inputResolve;
        }
    });
}

function updateCellInputMode(id, lang) {
    const sipEl = document.getElementById(`sip-${id}`);
    const needsStatic = (lang === 'cpp' || lang === 'java');
    sipEl.classList.toggle('hidden', !needsStatic);
}

function showCellOutput(id, stdout, stderr) {
    const outWrapper = document.getElementById(`out-${id}`);
    const outBox = document.getElementById(`ob-${id}`);
    const errBox = document.getElementById(`eb-${id}`);
    outBox.textContent = stdout || '(no output)';

    if (stderr && stderr.trim()) {
        errBox.textContent = stderr;
        errBox.classList.remove('hidden');
    } else {
        errBox.classList.add('hidden');
    }

    outWrapper.classList.remove('hidden');
}

async function loadHistory() {
    const container = document.getElementById('history-list');
    const countEl = document.getElementById('history-count');
    if (!state.currentUser) {
        container.innerHTML = '<p class="side-msg">Authentication required.</p>';
        countEl.textContent = '';
        return;
    }

    container.innerHTML = '<p class="side-msg">Loading...</p>';
    countEl.textContent = '';

    try {
        const allJobs = await fetchJson('/api/history', {}, true);
        const jobs = state.historyFilter === 'mine'
            ? allJobs.filter(job => isCurrentUserJob(job))
            : allJobs;

        state.jobsById = {};
        allJobs.forEach(job => { state.jobsById[job.job_id] = job; });

        const mineCount = allJobs.filter(job => isCurrentUserJob(job)).length;
        countEl.textContent = `${allJobs.length} visible - ${mineCount} yours`;

        if (!jobs.length) {
            container.innerHTML = `<p class="side-msg">${state.historyFilter === 'mine' ? 'No jobs from your account yet.' : 'No jobs visible yet.'}</p>`;
            return;
        }

        container.innerHTML = jobs.map(job => {
            const isMine = isCurrentUserJob(job);
            const hasError = !!(job.error && job.error.trim());
            const raw = hasError ? job.error : (job.output || '(no output)');
            const lines = raw.split('\n').slice(0, 3).join('\n');
            const preview = sanitizeHtml(lines.length > 140 ? lines.slice(0, 140) + '...' : lines);
            const userName = sanitizeHtml(job.user || job.user_email || 'anon');
            const lang = job.language || 'unknown';
            const youBadge = isMine ? '<span class="you-badge">you</span>' : '';
            const errorDot = hasError ? '<span class="error-dot">&#9679;</span>' : '';

            return `
                <div class="job-card${isMine ? ' mine' : ''}${hasError ? ' has-error' : ''}"
                     data-jobid="${sanitizeHtml(job.job_id)}"
                     onclick="openJobById(this.dataset.jobid)">
                    <div class="job-card-header">
                        <div class="job-card-header-left">
                            <span class="job-lang-badge lang-${lang}">${lang.toUpperCase()}</span>
                            ${errorDot}
                        </div>
                        <span class="job-card-time">${sanitizeHtml(job.timestamp || '')}</span>
                    </div>
                    <div class="job-card-user">
                        ${youBadge} ${userName}
                        <span class="job-card-id">#${sanitizeHtml(job.job_id)}</span>
                    </div>
                    <div class="job-card-output">${preview}</div>
                    <div class="job-card-hint">Click to inspect</div>
                </div>`;
        }).join('');
    } catch (error) {
        container.innerHTML = `<p class="side-msg" style="color:var(--red)">Could not load history: ${sanitizeHtml(error.message)}</p>`;
    }
}

function isCurrentUserJob(job) {
    if (!state.currentUser) return false;
    return job.user_id === currentUserId()
        || job.user_email === state.currentUser.email
        || job.user === state.currentUser.name
        || job.user === state.currentUser.email;
}

async function loadMySessions() {
    const container = document.getElementById('my-sessions-list');
    if (!state.currentUser) {
        container.innerHTML = '<p class="side-msg">Authentication required.</p>';
        return;
    }

    container.innerHTML = '<p class="side-msg">Loading...</p>';
    try {
        const sessions = await fetchJson('/api/sessions/mine', {}, true);
        container.innerHTML = renderSessionCards(sessions, false);
        bindSessionActions(container, false);
    } catch (error) {
        container.innerHTML = `<p class="side-msg" style="color:var(--red)">Could not load sessions: ${sanitizeHtml(error.message)}</p>`;
    }
}

async function loadAdminSessions() {
    const container = document.getElementById('admin-sessions-list');
    if (state.currentUser?.role !== 'admin') {
        container.innerHTML = '<p class="side-msg">Admin login required.</p>';
        return;
    }

    container.innerHTML = '<p class="side-msg">Loading...</p>';
    try {
        const sessions = await fetchJson('/api/admin/sessions', {}, true);
        container.innerHTML = renderSessionCards(sessions, true);
        bindSessionActions(container, true);
    } catch (error) {
        container.innerHTML = `<p class="side-msg" style="color:var(--red)">Could not load admin sessions: ${sanitizeHtml(error.message)}</p>`;
    }
}

function renderSessionCards(sessions, includeUser) {
    if (!sessions.length) {
        return '<p class="side-msg">No active sessions.</p>';
    }

    return sessions.map(record => `
        <div class="session-card">
            <div class="session-card-main">
                <div class="session-card-title">
                    ${sanitizeHtml(record.name || record.email || record.user_id || 'session')}
                    ${record.is_current ? '<span class="you-badge">current</span>' : ''}
                </div>
                <div class="session-card-meta">${sanitizeHtml(record.role)} - started ${sanitizeHtml(record.started_at || '')}</div>
                <div class="session-card-meta">last seen ${sanitizeHtml(record.last_seen || '')}</div>
                ${includeUser ? `<div class="session-card-meta">${sanitizeHtml(record.email || record.user_id || '')}</div>` : ''}
                <div class="session-card-meta">session ${sanitizeHtml(record.session_id)}</div>
            </div>
            <button class="session-revoke-btn" data-session-id="${sanitizeHtml(record.session_id)}">Revoke</button>
        </div>
    `).join('');
}

function bindSessionActions(container, isAdminView) {
    container.querySelectorAll('.session-revoke-btn').forEach(button => {
        button.addEventListener('click', async () => {
            const sessionId = button.dataset.sessionId;
            const label = isAdminView ? 'Revoke this user session?' : 'Revoke this session?';
            if (!confirm(label)) return;

            try {
                await fetchJson(`/api/sessions/${sessionId}`, { method: 'DELETE' }, true);
                await loadMySessions();
                if (isAdminView) await loadAdminSessions();
                if (sessionId === state.currentUser?.session_id) {
                    applyAuthState({ authenticated: false });
                    renderAuthOverlay();
                }
            } catch (error) {
                alert(error.message);
            }
        });
    });
}

function openJobById(jobId) {
    const job = state.jobsById[jobId];
    if (job) openJobModal(job);
}

window.openJobById = openJobById;

function openJobModal(job) {
    state.modalJob = job;
    const lang = job.language || 'unknown';
    const hasError = !!(job.error && job.error.trim());

    document.getElementById('modal-lang-badge').textContent = lang.toUpperCase();
    document.getElementById('modal-lang-badge').className = `job-lang-badge lang-${lang}`;
    document.getElementById('modal-user-line').textContent = isCurrentUserJob(job) ? 'you' : (job.user || job.user_email || 'anon');
    document.getElementById('modal-user-line').className = 'modal-user-line' + (isCurrentUserJob(job) ? ' modal-user-me' : '');
    document.getElementById('modal-job-id').textContent = `job #${job.job_id || ''}`;
    document.getElementById('modal-timestamp').textContent = job.timestamp || '';
    document.getElementById('modal-code').textContent = job.code || '(no code)';

    const inputSection = document.getElementById('modal-input-section');
    const outputSection = document.getElementById('modal-output-section');
    const inputEl = document.getElementById('modal-input');
    const outputEl = document.getElementById('modal-output');
    const errorEl = document.getElementById('modal-error');

    if (job.stdin && job.stdin.trim()) {
        inputSection.classList.remove('hidden');
        inputEl.textContent = job.stdin;
    } else {
        inputSection.classList.add('hidden');
    }

    if (job.output && job.output.trim()) {
        outputSection.classList.remove('hidden');
        outputEl.textContent = job.output;
    } else {
        outputSection.classList.add('hidden');
    }

    if (hasError) {
        errorEl.textContent = job.error;
        errorEl.classList.remove('hidden');
    } else {
        errorEl.classList.add('hidden');
    }

    document.getElementById('job-modal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
}

function closeJobModal() {
    document.getElementById('job-modal').classList.add('hidden');
    document.body.style.overflow = '';
    state.modalJob = null;
}

window.closeJobModal = closeJobModal;

function closeModal(event) {
    if (event.target === document.getElementById('job-modal')) closeJobModal();
}

window.closeModal = closeModal;

function loadCurrentModalJob() {
    if (!state.modalJob) return;
    const job = state.modalJob;
    closeJobModal();
    addCell(job.language || 'python', job.code || '', job.stdin || '', job.output || '', job.error || '');
}

window.loadCurrentModalJob = loadCurrentModalJob;

async function fetchJson(url, options = {}, allowAuthRedirect = false) {
    const response = await fetch(url, options);
    const payload = await response.json().catch(() => ({}));

    if (!response.ok) {
        const message = payload.error || `Request failed with status ${response.status}`;
        if (response.status === 401 && allowAuthRedirect) {
            applyAuthState({ authenticated: false });
            renderAuthOverlay();
        }
        throw new Error(message);
    }

    return payload;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function sanitizeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

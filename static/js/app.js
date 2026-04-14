// ============================================
// Nimbus Cloud Notebook IDE - Frontend Logic
// ============================================

// Configure marked for safe, clean rendering
marked.use({ gfm: true, breaks: true });

const CM_MODES = {
    python: 'python',
    cpp:    'text/x-c++src',
    java:   'text/x-java',
    sql:    'text/x-sql'
};

const SESSION_KEY = 'nimbus_username';

// ── Cell registry ──────────────────────────────────────────
// Each cell: { id, lang, editor (CodeMirror) }
const cellRegistry = {};
let cellOrder     = [];
let cellSerial    = 0;   // for unique DOM IDs
let globalExecN   = 0;   // notebook-wide execution counter [1], [2], …

let historyFilter = 'all';
let _jobsById     = {};
let _modalJob     = null;

// ── Bootstrap ──────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {

    // Session: restore username
    const usernameEl = document.getElementById('username');
    usernameEl.value = localStorage.getItem(SESSION_KEY) || 'student';
    usernameEl.addEventListener('input', () => {
        const name = usernameEl.value.trim();
        if (!name) return;
        localStorage.setItem(SESSION_KEY, name);
        const tick = document.getElementById('username-saved');
        tick.classList.remove('hidden');
        setTimeout(() => tick.classList.add('hidden'), 1500);
        loadHistory();
    });

    // Add-cell buttons
    document.getElementById('add-code-btn').addEventListener('click', () => addCodeCell());
    document.getElementById('add-text-btn').addEventListener('click', () => addTextCell());

    // History filter
    document.getElementById('filter-all').addEventListener('click', () => {
        historyFilter = 'all';
        document.getElementById('filter-all').classList.add('active');
        document.getElementById('filter-mine').classList.remove('active');
        loadHistory();
    });
    document.getElementById('filter-mine').addEventListener('click', () => {
        historyFilter = 'mine';
        document.getElementById('filter-mine').classList.add('active');
        document.getElementById('filter-all').classList.remove('active');
        loadHistory();
    });

    // Tabs
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
            document.querySelectorAll('.tab-content').forEach(c => c.classList.add('hidden'));
            btn.classList.add('active');
            document.getElementById(`tab-${btn.dataset.tab}`).classList.remove('hidden');
        });
    });

    document.getElementById('refresh-history').addEventListener('click', loadHistory);
    document.getElementById('refresh-hdfs').addEventListener('click', loadHDFSMap);

    document.getElementById('clear-history-btn').addEventListener('click', async () => {
        if (!confirm('Clear all job history? This cannot be undone.')) return;
        await fetch('/api/history', { method: 'DELETE' });
        _jobsById = {};
        loadHistory();
        loadHDFSMap();
    });

    // Close modal on Escape
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') closeJobModal();
    });

    // Start with one empty code cell
    addCodeCell();

    loadHistory();
    loadHDFSMap();
});

// ── Cell management ────────────────────────────────────────

function addCodeCell(lang = 'python', code = '', inputText = '', outputText = '', errorText = '') {
    return addCell(lang, code, inputText, outputText, errorText);
}

function addCell(lang = 'python', code = '', inputText = '', outputText = '', errorText = '') {
    const id = `c${++cellSerial}`;

    // Build cell HTML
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
                        <button class="stdin-toggle-btn hidden" id="stb-${id}" data-cell="${id}" title="Toggle stdin input">&#9166; stdin</button>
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
                <!-- Interactive input row: appears inline after output text when input() is called -->
                <div class="interactive-input-row hidden" id="ria-${id}">
                    <span class="interactive-input-gutter">In</span>
                    <input type="text" id="rif-${id}" class="interactive-input-field"
                           autocomplete="off" spellcheck="false"
                           placeholder="Type input and press Enter\u2026">
                    <button class="interactive-submit-btn" id="risb-${id}">&#9166;</button>
                </div>
                <pre class="error-box hidden" id="eb-${id}"></pre>
            </div>
        </div>
    `;

    document.getElementById('notebook-cells').appendChild(wrapper);

    // CodeMirror
    const cm = CodeMirror.fromTextArea(document.getElementById(`ta-${id}`), {
        mode:          CM_MODES[lang],
        theme:         'dracula',
        lineNumbers:   true,
        indentUnit:    4,
        tabSize:       4,
        indentWithTabs: false,
        lineWrapping:  true,
        extraKeys: {
            'Ctrl-Enter': () => runCell(id),
            'Cmd-Enter':  () => runCell(id),
        }
    });
    cm.setValue(code);

    // Language select
    const sel = document.getElementById(`ls-${id}`);
    sel.value = lang;
    sel.addEventListener('change', () => {
        cellRegistry[id].lang = sel.value;
        cm.setOption('mode', CM_MODES[sel.value]);
        updateCellInputMode(id, sel.value);
    });

    // Set initial stdin-panel visibility based on language
    updateCellInputMode(id, lang);
    if (inputText && (lang === 'cpp' || lang === 'java')) {
        document.getElementById(`stdin-${id}`).value = inputText;
        document.getElementById(`sip-${id}`).classList.remove('hidden');
        document.getElementById(`stb-${id}`).classList.add('active');
    }

    // Stdin toggle button (C++ / Java only)
    wrapper.querySelector('.stdin-toggle-btn').addEventListener('click', () => {
        const panel = document.getElementById(`sip-${id}`);
        const btn   = document.getElementById(`stb-${id}`);
        const open  = panel.classList.toggle('hidden');
        btn.classList.toggle('active', !open);
        if (!open) document.getElementById(`stdin-${id}`).focus();
    });

    // Interactive input submit (Python interactive mode)
    wrapper.querySelector('.interactive-submit-btn').addEventListener('click', () => {
        submitCellInput(id);
    });
    document.getElementById(`rif-${id}`).addEventListener('keydown', e => {
        if (e.key === 'Enter') submitCellInput(id);
    });

    // Run button
    wrapper.querySelector('.cell-run-btn').addEventListener('click', () => runCell(id));

    // Delete button
    wrapper.querySelector('.cell-del-btn').addEventListener('click', () => deleteCell(id));

    // Copy button
    wrapper.querySelector('.copy-btn').addEventListener('click', () => {
        const text = document.getElementById(`ob-${id}`).textContent;
        if (!text || text === '(no output)') return;
        navigator.clipboard.writeText(text).then(() => {
            const btn = wrapper.querySelector('.copy-btn');
            btn.textContent = 'Copied!';
            setTimeout(() => { btn.innerHTML = '&#10064; Copy'; }, 1500);
        });
    });

    // Register
    cellRegistry[id] = { id, lang, editor: cm };
    cellOrder.push(id);

    // Show pre-filled output (used when loading from history)
    if (outputText || errorText) showCellOutput(id, outputText, errorText);

    syncDeleteButtons();
    cm.focus();
    wrapper.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
}

function deleteCell(id) {
    if (cellOrder.length <= 1) return;
    document.querySelector(`[data-cellid="${id}"]`).remove();
    delete cellRegistry[id];
    cellOrder = cellOrder.filter(c => c !== id);
    syncDeleteButtons();
}

// Hide delete button when only one cell remains
function syncDeleteButtons() {
    const hide = cellOrder.length <= 1;
    document.querySelectorAll('.cell-del-btn').forEach(b => {
        b.style.visibility = hide ? 'hidden' : 'visible';
    });
}

// ── Text (Markdown) cells ──────────────────────────────────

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

    // Set initial content
    if (content) document.getElementById(`ta-${id}`).value = content;

    // Toggle button
    document.getElementById(`ttb-${id}`).addEventListener('click', () => {
        const editing = !document.getElementById(`tea-${id}`).classList.contains('hidden');
        setTextMode(id, editing ? 'preview' : 'edit');
    });

    // Double-click preview area to go back to editing
    document.getElementById(`tpa-${id}`).addEventListener('dblclick', () => setTextMode(id, 'edit'));

    // Delete
    wrapper.querySelector('.cell-del-btn').addEventListener('click', () => deleteCell(id));

    // Register
    cellRegistry[id] = { id, type: 'text' };
    cellOrder.push(id);

    syncDeleteButtons();
    document.getElementById(`ta-${id}`).focus();
    wrapper.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
}

function setTextMode(id, mode) {
    const editArea    = document.getElementById(`tea-${id}`);
    const previewArea = document.getElementById(`tpa-${id}`);
    const toggleBtn   = document.getElementById(`ttb-${id}`);
    const ta          = document.getElementById(`ta-${id}`);
    const mdEl        = document.getElementById(`md-${id}`);

    if (mode === 'preview') {
        const raw = ta.value.trim();
        mdEl.innerHTML = raw ? marked.parse(raw) : '<p style="color:var(--text-muted);font-style:italic">Empty — double-click to edit.</p>';
        editArea.classList.add('hidden');
        previewArea.classList.remove('hidden');
        toggleBtn.innerHTML = '&#9998; Edit';
    } else {
        editArea.classList.remove('hidden');
        previewArea.classList.add('hidden');
        toggleBtn.innerHTML = '&#128065; Preview';
        ta.focus();
    }
}

// ── Cell execution ─────────────────────────────────────────

async function runCell(id) {
    const cell = cellRegistry[id];
    if (!cell) return;

    const code = cell.editor.getValue().trim();
    if (!code) return;

    const user     = (document.getElementById('username').value || 'student').trim();
    const runBtn   = document.querySelector(`[data-cellid="${id}"] .cell-run-btn`);
    const statusEl = document.getElementById('job-status');

    runBtn.disabled  = true;
    runBtn.innerHTML = '&#9203;';
    statusEl.textContent = 'Submitting…';

    // For C++/Java: grab pre-filled stdin; Python uses interactive mode
    const stdin = (cell.lang === 'cpp' || cell.lang === 'java')
        ? (document.getElementById(`stdin-${id}`)?.value || '')
        : '';

    // Show output area immediately so streaming output appears right away
    const outWrapper = document.getElementById(`out-${id}`);
    const outBox     = document.getElementById(`ob-${id}`);
    const errBox     = document.getElementById(`eb-${id}`);
    outWrapper.classList.remove('hidden');
    outBox.textContent = '';
    errBox.textContent = '';
    errBox.classList.add('hidden');
    document.getElementById(`ec-${id}`).textContent = '';
    document.getElementById(`et-${id}`).textContent = '';
    hideCellInteractiveInput(id);

    const startTime = Date.now();
    try {
        const res = await fetch('/api/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ language: cell.lang, code, user, stdin })
        });
        const { job_id } = await res.json();
        statusEl.textContent = `#${job_id} running…`;

        // ── Polling loop ──────────────────────────────────────
        // waitingShown prevents re-showing the input box before the
        // backend has processed the previous input submission.
        let waitingShown = false;

        while (true) {
            await sleep(250);
            const poll = await fetch(`/api/status/${job_id}`);
            const job  = await poll.json();

            // Stream partial output in real time
            const partial = job.partial_output || job.output || '';
            if (partial) outBox.textContent = partial;

            if (job.waiting_for_input && !waitingShown) {
                // Python process called input() – show the inline input box
                waitingShown = true;
                showCellInteractiveInput(id, job_id);
                statusEl.textContent = `#${job_id} waiting for input\u2026`;
                await waitForCellInput(id);   // pauses until user submits
                waitingShown = false;
                statusEl.textContent = `#${job_id} running\u2026`;

            } else if (job.status === 'done') {
                const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
                globalExecN++;
                document.getElementById(`ec-${id}`).textContent = `[${globalExecN}]`;
                document.getElementById(`et-${id}`).textContent = `${elapsed}s`;
                statusEl.textContent = `#${job_id} done`;
                hideCellInteractiveInput(id);
                showCellOutput(id, job.output, job.error);
                loadHistory();
                loadHDFSMap();
                return;
            }
        }
    } catch (err) {
        hideCellInteractiveInput(id);
        showCellOutput(id, '', `Network error: ${err.message}`);
        statusEl.textContent = 'Error';
    } finally {
        runBtn.disabled  = false;
        runBtn.innerHTML = '&#9654; Run';
    }
}

// ── Interactive input helpers ───────────────────────────────

/** Show the inline input row and focus the field. */
function showCellInteractiveInput(id, jobId) {
    const row = document.getElementById(`ria-${id}`);
    row.dataset.jobid = jobId;
    row.classList.remove('hidden');
    document.getElementById(`rif-${id}`).focus();
}

/** Hide the inline input row. */
function hideCellInteractiveInput(id) {
    const row = document.getElementById(`ria-${id}`);
    if (row) row.classList.add('hidden');
}

/**
 * Returns a Promise that resolves when the user submits input.
 * The resolve function is stored on the cell registry entry so that
 * submitCellInput() can call it from a different event handler.
 */
function waitForCellInput(id) {
    return new Promise(resolve => {
        cellRegistry[id]._inputResolve = resolve;
    });
}

/**
 * Called by the submit button / Enter key.
 * Hides the input row, POSTs the value to the backend, and resolves
 * the Promise created by waitForCellInput().
 */
function submitCellInput(id) {
    const row   = document.getElementById(`ria-${id}`);
    const field = document.getElementById(`rif-${id}`);
    const jobId = row?.dataset.jobid;
    if (!jobId) return;

    const value = field.value;
    field.value = '';
    hideCellInteractiveInput(id);

    fetch(`/api/input/${jobId}`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ input: value }),
    });

    if (cellRegistry[id]?._inputResolve) {
        cellRegistry[id]._inputResolve();
        delete cellRegistry[id]._inputResolve;
    }
}

/**
 * Show/hide the static stdin panel and toggle button depending on
 * whether the language uses interactive mode (Python/SQL) or
 * pre-filled stdin (C++/Java).
 */
function updateCellInputMode(id, lang) {
    const stdinBtn = document.getElementById(`stb-${id}`);
    const sipEl    = document.getElementById(`sip-${id}`);
    const needsStatic = (lang === 'cpp' || lang === 'java');

    stdinBtn.classList.toggle('hidden', !needsStatic);
    if (!needsStatic && sipEl && !sipEl.classList.contains('hidden')) {
        sipEl.classList.add('hidden');
        stdinBtn.classList.remove('active');
    }
}

function showCellOutput(id, stdout, stderr) {
    const outWrapper = document.getElementById(`out-${id}`);
    const outBox     = document.getElementById(`ob-${id}`);
    const errBox     = document.getElementById(`eb-${id}`);

    outBox.textContent = stdout || '(no output)';

    if (stderr && stderr.trim()) {
        errBox.textContent = stderr;
        errBox.classList.remove('hidden');
    } else {
        errBox.classList.add('hidden');
    }

    outWrapper.classList.remove('hidden');
}

// ── Job history panel ──────────────────────────────────────

async function loadHistory() {
    const container = document.getElementById('history-list');
    const countEl   = document.getElementById('history-count');
    container.innerHTML = '<p class="side-msg">Loading…</p>';
    countEl.textContent = '';

    const currentUser = (document.getElementById('username').value || 'student').trim();

    try {
        const res     = await fetch('/api/history');
        const allJobs = await res.json();
        const jobs    = historyFilter === 'mine'
            ? allJobs.filter(j => j.user === currentUser)
            : allJobs;

        _jobsById = {};
        allJobs.forEach(j => { _jobsById[j.job_id] = j; });

        const mine = allJobs.filter(j => j.user === currentUser).length;
        countEl.textContent = `${allJobs.length} total · ${mine} yours`;

        if (!jobs.length) {
            const msg = historyFilter === 'mine' ? 'No jobs from you yet.' : 'No jobs yet.';
            container.innerHTML = `<p class="side-msg">${msg}</p>`;
            return;
        }

        container.innerHTML = jobs.map(job => {
            const isMe      = job.user === currentUser;
            const hasError  = !!(job.error && job.error.trim());
            const raw       = hasError ? job.error : (job.output || '(no output)');
            const lines     = raw.split('\n').slice(0, 3).join('\n');
            const preview   = sanitizeHtml(lines.length > 140 ? lines.slice(0, 140) + '\u2026' : lines);
            const userName  = sanitizeHtml(job.user || 'anon');
            const lang      = job.language || 'unknown';
            const youBadge  = isMe ? '<span class="you-badge">you</span>' : '';
            const errorDot  = hasError ? '<span class="error-dot">&#9679;</span>' : '';

            return `
                <div class="job-card${isMe ? ' mine' : ''}${hasError ? ' has-error' : ''}"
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
                    <div class="job-card-hint">Click to view &rarr;</div>
                </div>`;
        }).join('');
    } catch {
        container.innerHTML = '<p class="side-msg" style="color:var(--red)">Could not load history.</p>';
    }
}

// ── Job detail modal ───────────────────────────────────────

function openJobById(jobId) {
    const job = _jobsById[jobId];
    if (job) openJobModal(job);
}

function openJobModal(job) {
    try {
        _modalJob = job;
        const lang     = job.language || 'unknown';
        const hasError = !!(job.error && job.error.trim());

        document.getElementById('modal-lang-badge').textContent  = lang.toUpperCase();
        document.getElementById('modal-lang-badge').className    = `job-lang-badge lang-${lang}`;

        const me = (document.getElementById('username').value || 'student').trim();
        const isMe = job.user === me;
        document.getElementById('modal-user-line').textContent = isMe ? 'you' : (job.user || 'anon');
        document.getElementById('modal-user-line').className   = 'modal-user-line' + (isMe ? ' modal-user-me' : '');

        document.getElementById('modal-job-id').textContent    = 'job #' + (job.job_id || '');
        document.getElementById('modal-timestamp').textContent = job.timestamp || '';
        document.getElementById('modal-code').textContent      = job.code || '(no code)';

        const inputSection = document.getElementById('modal-input-section');
        const inputEl      = document.getElementById('modal-input');
        const outSection   = document.getElementById('modal-output-section');
        const outEl        = document.getElementById('modal-output');
        const errEl        = document.getElementById('modal-error');

        if (job.stdin && job.stdin.trim()) {
            inputSection.classList.remove('hidden');
            inputEl.textContent = job.stdin;
        } else {
            inputSection.classList.add('hidden');
        }

        if (job.output && job.output.trim()) {
            outSection.classList.remove('hidden');
            outEl.textContent = job.output;
        } else {
            outSection.classList.add('hidden');
        }

        if (hasError) {
            errEl.textContent = job.error;
            errEl.classList.remove('hidden');
        } else {
            errEl.classList.add('hidden');
        }

        document.getElementById('job-modal').classList.remove('hidden');
        document.body.style.overflow = 'hidden';
    } catch {}
}

function closeJobModal() {
    document.getElementById('job-modal').classList.add('hidden');
    document.body.style.overflow = '';
    _modalJob = null;
}

function closeModal(e) {
    if (e.target === document.getElementById('job-modal')) closeJobModal();
}

// Load a history job into a brand-new cell at the bottom
function loadCurrentModalJob() {
    if (!_modalJob) return;
    const job = _modalJob;
    closeJobModal();
    addCell(job.language || 'python', job.code || '', job.stdin || '', job.output || '', job.error || '');
}

// ── HDFS block map ─────────────────────────────────────────

async function loadHDFSMap() {
    const container = document.getElementById('hdfs-map');
    container.innerHTML = '<p class="side-msg">Loading…</p>';
    try {
        const res      = await fetch('/api/hdfs/blocks');
        const blockMap = await res.json();
        container.innerHTML = Object.entries(blockMap).map(([node, blocks]) => `
            <div class="datanode-section">
                <div class="datanode-title">&#128230; ${node} (${blocks.length} blocks)</div>
                <div class="block-grid">
                    ${blocks.length
                        ? blocks.map(b => `<span class="block-chip">${b.split('_block_')[0]}..${b.split('_block_')[1] || ''}</span>`).join('')
                        : '<span class="side-msg">empty</span>'}
                </div>
            </div>`).join('');
    } catch {
        container.innerHTML = '<p class="side-msg" style="color:var(--red)">Could not load HDFS map.</p>';
    }
}

// ── Utilities ──────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function sanitizeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeAttr(str) {
    return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

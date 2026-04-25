import json
import os
import threading
import time
import uuid
from functools import wraps

from flask import Flask, jsonify, render_template, request, session
from flask_cors import CORS
from google.auth.transport import requests as google_requests
from google.oauth2 import id_token
from werkzeug.security import check_password_hash, generate_password_hash

from executor import PYTHON_INPUT_MARKER, execute_code, start_interactive_python
from job_history import JobHistoryStore

app = Flask(__name__, template_folder='../templates', static_folder='../static')
app.secret_key = os.getenv('FLASK_SECRET_KEY', 'nimbus-dev-secret-change-me')
app.config['SESSION_COOKIE_HTTPONLY'] = True
app.config['SESSION_COOKIE_SAMESITE'] = 'Lax'
app.config['SESSION_COOKIE_SECURE'] = os.getenv('SESSION_COOKIE_SECURE', 'false').lower() == 'true'
CORS(app, supports_credentials=True)

GOOGLE_CLIENT_ID = os.getenv('GOOGLE_CLIENT_ID', '').strip()
ADMIN_USERNAME = os.getenv('NIMBUS_ADMIN_USERNAME', 'admin').strip() or 'admin'
ADMIN_PASSWORD = os.getenv('NIMBUS_ADMIN_PASSWORD', 'admin123')
SESSION_TIMEOUT_SECONDS = int(os.getenv('SESSION_TIMEOUT_SECONDS', '1800'))

BASE_DIR = os.path.dirname(__file__)
DATA_DIR = os.path.join(BASE_DIR, '..', 'data')
USERS_FILE = os.path.join(DATA_DIR, 'users.json')
SESSIONS_FILE = os.path.join(DATA_DIR, 'sessions.json')
JOB_HISTORY_FILE = os.path.join(DATA_DIR, 'job_history.json')
APP_CONFIG_FILE = os.path.join(DATA_DIR, 'app_config.json')

os.makedirs(DATA_DIR, exist_ok=True)
job_store = {}
job_lock = threading.Lock()
session_lock = threading.Lock()


def read_json_file(path, default):
    if not os.path.exists(path):
        return default
    try:
        with open(path, 'r', encoding='utf-8') as fh:
            return json.load(fh)
    except (OSError, json.JSONDecodeError):
        return default


def write_json_file(path, data):
    tmp_path = f'{path}.tmp'
    with open(tmp_path, 'w', encoding='utf-8') as fh:
        json.dump(data, fh, indent=2)
    os.replace(tmp_path, path)


history_store = JobHistoryStore(JOB_HISTORY_FILE, read_json_file, write_json_file)


def load_app_config():
    return read_json_file(APP_CONFIG_FILE, {})


def save_app_config(data):
    write_json_file(APP_CONFIG_FILE, data)


def get_google_client_id():
    if GOOGLE_CLIENT_ID:
        return GOOGLE_CLIENT_ID
    return str(load_app_config().get('google_client_id', '')).strip()


def utc_now():
    return time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime())


def current_epoch():
    return time.time()


def client_ip():
    forwarded = request.headers.get('X-Forwarded-For', '')
    if forwarded:
        return forwarded.split(',')[0].strip()
    return request.remote_addr or 'unknown'


def cleanup_expired_sessions_locked(sessions_data):
    now = current_epoch()
    active = []
    changed = False
    for record in sessions_data.get('sessions', []):
        if now - float(record.get('last_seen_epoch', 0)) <= SESSION_TIMEOUT_SECONDS:
            active.append(record)
        else:
            changed = True
    sessions_data['sessions'] = active
    return changed


def load_users():
    return read_json_file(USERS_FILE, {'users': []})


def save_users(data):
    write_json_file(USERS_FILE, data)


def load_sessions():
    return read_json_file(SESSIONS_FILE, {'sessions': []})


def save_sessions(data):
    write_json_file(SESSIONS_FILE, data)


def public_session_view(record):
    return {
        'session_id': record['session_id'],
        'user_id': record.get('user_id', ''),
        'name': record.get('name', ''),
        'email': record.get('email', ''),
        'picture': record.get('picture', ''),
        'role': record.get('role', 'user'),
        'started_at': record.get('started_at', ''),
        'last_seen': record.get('last_seen', ''),
        'is_current': record['session_id'] == session.get('session_id'),
        'ip': record.get('ip', ''),
        'user_agent': record.get('user_agent', ''),
    }


def persist_session(record):
    with session_lock:
        data = load_sessions()
        cleanup_expired_sessions_locked(data)
        sessions = [item for item in data['sessions'] if item['session_id'] != record['session_id']]
        sessions.append(record)
        data['sessions'] = sessions
        save_sessions(data)


def create_session_record(user_id, name, email, role='user', picture=''):
    now_epoch = time.time()
    now_text = utc_now()
    record = {
        'session_id': uuid.uuid4().hex,
        'user_id': user_id,
        'name': name,
        'email': email,
        'picture': picture,
        'role': role,
        'started_at': now_text,
        'last_seen': now_text,
        'last_seen_epoch': now_epoch,
        'ip': client_ip(),
        'user_agent': request.headers.get('User-Agent', '')[:240],
    }
    persist_session(record)
    session.permanent = True
    session['session_id'] = record['session_id']
    return record


def get_current_session():
    session_id = session.get('session_id')
    if not session_id:
        return None

    with session_lock:
        data = load_sessions()
        changed = cleanup_expired_sessions_locked(data)
        record = next((item for item in data['sessions'] if item['session_id'] == session_id), None)
        if record:
            now_epoch = current_epoch()
            record['last_seen_epoch'] = now_epoch
            record['last_seen'] = utc_now()
            changed = True
        if changed:
            save_sessions(data)
    if not record:
        session.pop('session_id', None)
    return record


def end_session(session_id):
    with session_lock:
        data = load_sessions()
        cleanup_expired_sessions_locked(data)
        before = len(data['sessions'])
        data['sessions'] = [item for item in data['sessions'] if item['session_id'] != session_id]
        if len(data['sessions']) != before:
            save_sessions(data)


def require_login(view_fn):
    @wraps(view_fn)
    def wrapped(*args, **kwargs):
        current = get_current_session()
        if not current:
            return jsonify({'error': 'Authentication required'}), 401
        request.current_session = current
        return view_fn(*args, **kwargs)

    return wrapped


def require_admin(view_fn):
    @wraps(view_fn)
    @require_login
    def wrapped(*args, **kwargs):
        current = request.current_session
        if current.get('role') != 'admin':
            return jsonify({'error': 'Admin access required'}), 403
        return view_fn(*args, **kwargs)

    return wrapped


def verify_google_credential(credential):
    google_client_id = get_google_client_id()
    if not google_client_id:
        raise ValueError('Google sign-in is not configured on the server')

    payload = id_token.verify_oauth2_token(
        credential,
        google_requests.Request(),
        google_client_id,
    )
    if payload.get('iss') not in ('accounts.google.com', 'https://accounts.google.com'):
        raise ValueError('Invalid Google issuer')
    email = payload.get('email', '').strip().lower()
    if not email:
        raise ValueError('Google account did not provide an email')
    return payload


def local_auth_enabled():
    return True


def find_user_by_email(email):
    normalized_email = email.strip().lower()
    users = load_users()
    return next((u for u in users['users'] if u.get('email') == normalized_email), None)


def create_local_user(name, email, password):
    normalized_email = email.strip().lower()
    user_id = normalized_email
    users = load_users()
    if any(u.get('email') == normalized_email for u in users['users']):
        raise ValueError('An account with that email already exists')
    now_text = utc_now()
    users['users'].append({
        'user_id': user_id,
        'email': normalized_email,
        'name': name.strip() or normalized_email.split('@')[0],
        'picture': '',
        'provider': 'local',
        'password_hash': generate_password_hash(password),
        'created_at': now_text,
        'last_login_at': now_text,
    })
    save_users(users)
    return next(u for u in users['users'] if u.get('email') == normalized_email)


def authenticate_local_user(email, password):
    user = find_user_by_email(email)
    if not user or user.get('provider') != 'local':
        raise ValueError('Invalid email or password')
    password_hash = user.get('password_hash', '')
    if not password_hash or not check_password_hash(password_hash, password):
        raise ValueError('Invalid email or password')

    users = load_users()
    for existing in users['users']:
        if existing.get('email') == user.get('email'):
            existing['last_login_at'] = utc_now()
            break
    save_users(users)
    return next(u for u in users['users'] if u.get('email') == user.get('email'))


def upsert_google_user(payload):
    email = payload['email'].strip().lower()
    user_id = payload.get('sub') or email
    users = load_users()
    existing = next((u for u in users['users'] if u.get('user_id') == user_id or u.get('email') == email), None)
    now_text = utc_now()
    if existing:
        existing['name'] = payload.get('name', existing.get('name', email))
        existing['picture'] = payload.get('picture', existing.get('picture', ''))
        existing['last_login_at'] = now_text
        is_new = False
    else:
        users['users'].append({
            'user_id': user_id,
            'email': email,
            'name': payload.get('name', email),
            'picture': payload.get('picture', ''),
            'provider': 'google',
            'created_at': now_text,
            'last_login_at': now_text,
        })
        is_new = True
    save_users(users)
    user = next(u for u in users['users'] if u.get('user_id') == user_id or u.get('email') == email)
    return user, is_new


def serialize_auth_state(current):
    google_client_id = get_google_client_id()
    if not current:
        return {
            'authenticated': False,
            'google_enabled': bool(google_client_id),
            'local_auth_enabled': local_auth_enabled(),
            'admin_username': ADMIN_USERNAME,
            'session_timeout_seconds': SESSION_TIMEOUT_SECONDS,
        }
    return {
        'authenticated': True,
        'google_enabled': bool(google_client_id),
        'local_auth_enabled': local_auth_enabled(),
        'admin_username': ADMIN_USERNAME,
        'session_timeout_seconds': SESSION_TIMEOUT_SECONDS,
        'user': {
            'session_id': current['session_id'],
            'user_id': current.get('user_id', ''),
            'name': current.get('name', ''),
            'email': current.get('email', ''),
            'picture': current.get('picture', ''),
            'role': current.get('role', 'user'),
            'started_at': current.get('started_at', ''),
            'last_seen': current.get('last_seen', ''),
        },
    }


def filter_jobs_for_user(jobs, current):
    if current.get('role') == 'admin':
        return jobs

    accepted_names = {current.get('name', ''), current.get('email', '')}
    accepted_names.discard('')
    result = []
    for job in jobs:
        if job.get('user_id') == current.get('user_id'):
            result.append(job)
            continue
        if job.get('user_email') == current.get('email'):
            result.append(job)
            continue
        if job.get('user') in accepted_names:
            result.append(job)
    return result


def run_python_interactive_bg(proc, temp_path, job_id, current, code):
    output_parts = []
    stderr_parts = []

    def read_stderr():
        while True:
            b = proc.stderr.read(1)
            if not b:
                break
            stderr_parts.append(b.decode('utf-8', errors='replace'))

    stderr_thread = threading.Thread(target=read_stderr, daemon=True)
    stderr_thread.start()

    try:
        while True:
            b = proc.stdout.read(1)
            if not b:
                break

            if b == PYTHON_INPUT_MARKER:
                with job_lock:
                    job_store[job_id]['partial_output'] = ''.join(output_parts)
                    job_store[job_id]['status'] = 'waiting'
                    job_store[job_id]['waiting_for_input'] = True

                event = job_store[job_id]['input_event']
                event.wait(timeout=300)
                event.clear()

                with job_lock:
                    user_input = job_store[job_id].get('pending_input', '')
                    job_store[job_id]['status'] = 'running'
                    job_store[job_id]['waiting_for_input'] = False

                try:
                    proc.stdin.write((user_input + '\n').encode('utf-8'))
                    proc.stdin.flush()
                except (BrokenPipeError, OSError):
                    break

                output_parts.append(user_input + '\n')
                with job_lock:
                    job_store[job_id]['partial_output'] = ''.join(output_parts)

            else:
                ch = b.decode('utf-8', errors='replace')
                output_parts.append(ch)
                with job_lock:
                    job_store[job_id]['partial_output'] = ''.join(output_parts)

        proc.wait()
        stderr_thread.join(timeout=2)

        final_output = ''.join(output_parts)
        final_error = ''.join(stderr_parts)
        collected_stdin = '\n'.join(job_store[job_id].get('collected_inputs', []))
        timestamp = time.strftime('%Y-%m-%d %H:%M:%S')

        history_store.write_job({
            'job_id': job_id,
            'user': current.get('name', ''),
            'user_id': current.get('user_id', ''),
            'user_email': current.get('email', ''),
            'language': 'python',
            'code': code,
            'stdin': collected_stdin,
            'output': final_output,
            'error': final_error,
            'timestamp': timestamp,
        })

        with job_lock:
            job_store[job_id]['status'] = 'done'
            job_store[job_id]['output'] = final_output
            job_store[job_id]['partial_output'] = final_output
            job_store[job_id]['error'] = final_error
            job_store[job_id]['waiting_for_input'] = False

    except Exception as exc:
        with job_lock:
            job_store[job_id]['status'] = 'done'
            job_store[job_id]['error'] = str(exc)
    finally:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            try:
                pipe.close()
            except OSError:
                pass


@app.route('/')
def index():
    return render_template('index.html')


@app.route('/api/auth/config', methods=['GET'])
def auth_config():
    google_client_id = get_google_client_id()
    return jsonify({
        'google_enabled': bool(google_client_id),
        'google_client_id': google_client_id,
        'local_auth_enabled': local_auth_enabled(),
        'admin_username': ADMIN_USERNAME,
        'session_timeout_seconds': SESSION_TIMEOUT_SECONDS,
    })


@app.route('/api/auth/session', methods=['GET'])
def auth_session():
    return jsonify(serialize_auth_state(get_current_session()))


@app.route('/api/auth/google', methods=['POST'])
def google_login():
    data = request.get_json() or {}
    credential = (data.get('credential') or '').strip()
    if not credential:
        return jsonify({'error': 'Missing Google credential'}), 400

    try:
        payload = verify_google_credential(credential)
        user, created = upsert_google_user(payload)
        current = create_session_record(
            user_id=user['user_id'],
            name=user['name'],
            email=user['email'],
            role='user',
            picture=user.get('picture', ''),
        )
        response = serialize_auth_state(current)
        response['created'] = created
        return jsonify(response)
    except ValueError as exc:
        return jsonify({'error': str(exc)}), 400


@app.route('/api/auth/local/signup', methods=['POST'])
def local_signup():
    data = request.get_json() or {}
    name = str(data.get('name', '')).strip()
    email = str(data.get('email', '')).strip().lower()
    password = str(data.get('password', ''))
    if not email or '@' not in email:
        return jsonify({'error': 'Enter a valid email address'}), 400
    if len(password) < 6:
        return jsonify({'error': 'Password must be at least 6 characters'}), 400

    try:
        user = create_local_user(name, email, password)
    except ValueError as exc:
        return jsonify({'error': str(exc)}), 400

    current = create_session_record(
        user_id=user['user_id'],
        name=user.get('name', email),
        email=user['email'],
        role='user',
        picture='',
    )
    response = serialize_auth_state(current)
    response['created'] = True
    return jsonify(response)


@app.route('/api/auth/local/login', methods=['POST'])
def local_login():
    data = request.get_json() or {}
    email = str(data.get('email', '')).strip().lower()
    password = str(data.get('password', ''))
    if not email or not password:
        return jsonify({'error': 'Email and password are required'}), 400

    try:
        user = authenticate_local_user(email, password)
    except ValueError as exc:
        return jsonify({'error': str(exc)}), 401

    current = create_session_record(
        user_id=user['user_id'],
        name=user.get('name', email),
        email=user['email'],
        role='user',
        picture='',
    )
    response = serialize_auth_state(current)
    response['created'] = False
    return jsonify(response)


@app.route('/api/auth/admin/login', methods=['POST'])
def admin_login():
    data = request.get_json() or {}
    username = (data.get('username') or '').strip()
    password = data.get('password') or ''

    if username != ADMIN_USERNAME or password != ADMIN_PASSWORD:
        return jsonify({'error': 'Invalid admin credentials'}), 401

    current = create_session_record(
        user_id='admin',
        name=ADMIN_USERNAME,
        email='',
        role='admin',
        picture='',
    )
    return jsonify(serialize_auth_state(current))


@app.route('/api/auth/logout', methods=['POST'])
@require_login
def logout():
    current = request.current_session
    end_session(current['session_id'])
    session.clear()
    return jsonify({'status': 'logged_out'})


@app.route('/api/auth/heartbeat', methods=['POST'])
@require_login
def heartbeat():
    current = get_current_session()
    return jsonify({'status': 'ok', 'last_seen': current.get('last_seen', '')})


@app.route('/api/sessions/mine', methods=['GET'])
@require_login
def my_sessions():
    current = request.current_session
    with session_lock:
        data = load_sessions()
        changed = cleanup_expired_sessions_locked(data)
        if changed:
            save_sessions(data)
        records = [
            public_session_view(item)
            for item in data['sessions']
            if item.get('user_id') == current.get('user_id') and item.get('role') == current.get('role')
        ]
    records.sort(key=lambda item: item.get('last_seen', ''), reverse=True)
    return jsonify(records)


@app.route('/api/admin/sessions', methods=['GET'])
@require_admin
def all_sessions():
    with session_lock:
        data = load_sessions()
        changed = cleanup_expired_sessions_locked(data)
        if changed:
            save_sessions(data)
        records = [public_session_view(item) for item in data['sessions']]
    records.sort(key=lambda item: item.get('last_seen', ''), reverse=True)
    return jsonify(records)


@app.route('/api/admin/auth-config', methods=['GET'])
@require_admin
def get_auth_config():
    google_client_id = get_google_client_id()
    return jsonify({
        'google_enabled': bool(google_client_id),
        'google_client_id': google_client_id,
        'source': 'env' if GOOGLE_CLIENT_ID else 'file',
    })


@app.route('/api/admin/auth-config', methods=['POST'])
@require_admin
def update_auth_config():
    if GOOGLE_CLIENT_ID:
        return jsonify({'error': 'GOOGLE_CLIENT_ID is locked by environment configuration'}), 409

    data = request.get_json() or {}
    google_client_id = str(data.get('google_client_id', '')).strip()
    if not google_client_id:
        return jsonify({'error': 'Google client ID is required'}), 400

    app_config = load_app_config()
    app_config['google_client_id'] = google_client_id
    save_app_config(app_config)

    return jsonify({
        'status': 'saved',
        'google_enabled': True,
        'google_client_id': google_client_id,
    })


@app.route('/api/sessions/<session_id>', methods=['DELETE'])
@require_login
def revoke_session(session_id):
    current = request.current_session
    with session_lock:
        data = load_sessions()
        changed = cleanup_expired_sessions_locked(data)
        target = next((item for item in data['sessions'] if item['session_id'] == session_id), None)
        if not target:
            if changed:
                save_sessions(data)
            return jsonify({'error': 'Session not found'}), 404
        same_owner = target.get('user_id') == current.get('user_id') and target.get('role') == current.get('role')
        if current.get('role') != 'admin' and not same_owner:
            if changed:
                save_sessions(data)
            return jsonify({'error': 'Not allowed to revoke that session'}), 403
        data['sessions'] = [item for item in data['sessions'] if item['session_id'] != session_id]
        save_sessions(data)

    if session_id == session.get('session_id'):
        session.clear()
    return jsonify({'status': 'revoked'})


@app.route('/api/run', methods=['POST'])
@require_login
def run_code():
    data = request.get_json() or {}
    language = data.get('language', 'python')
    code = data.get('code', '')
    stdin_data = data.get('stdin', '')
    current = request.current_session

    if not code.strip():
        return jsonify({'error': 'No code provided'}), 400

    job_id = str(uuid.uuid4())[:8]

    if language == 'python':
        proc, temp_path = start_interactive_python(code, job_id)

        with job_lock:
            job_store[job_id] = {
                'status': 'running',
                'output': '',
                'partial_output': '',
                'error': '',
                'language': language,
                'user': current.get('name', ''),
                'user_id': current.get('user_id', ''),
                'code': code,
                'stdin': '',
                'timestamp': time.strftime('%Y-%m-%d %H:%M:%S'),
                'waiting_for_input': False,
                'input_event': threading.Event(),
                'pending_input': '',
                'collected_inputs': [],
            }

        thread = threading.Thread(
            target=run_python_interactive_bg,
            args=(proc, temp_path, job_id, current, code),
            daemon=True,
        )
        thread.start()

    else:
        with job_lock:
            job_store[job_id] = {
                'status': 'running',
                'output': '',
                'partial_output': '',
                'error': '',
                'language': language,
                'user': current.get('name', ''),
                'user_id': current.get('user_id', ''),
                'code': code,
                'stdin': stdin_data,
                'timestamp': time.strftime('%Y-%m-%d %H:%M:%S'),
                'waiting_for_input': False,
            }

        def run_in_background():
            result = execute_code(language, code, job_id, stdin_data)
            output = result.get('output', '')
            error = result.get('error', '')
            timestamp = time.strftime('%Y-%m-%d %H:%M:%S')

            history_store.write_job({
                'job_id': job_id,
                'user': current.get('name', ''),
                'user_id': current.get('user_id', ''),
                'user_email': current.get('email', ''),
                'language': language,
                'code': code,
                'stdin': stdin_data,
                'output': output,
                'error': error,
                'timestamp': timestamp,
            })

            with job_lock:
                job_store[job_id]['status'] = 'done'
                job_store[job_id]['output'] = output
                job_store[job_id]['partial_output'] = output
                job_store[job_id]['error'] = error

        thread = threading.Thread(target=run_in_background, daemon=True)
        thread.start()

    return jsonify({'job_id': job_id, 'status': 'running'})


@app.route('/api/input/<job_id>', methods=['POST'])
@require_login
def provide_input(job_id):
    data = request.get_json() or {}
    user_input = data.get('input', '')

    with job_lock:
        job = job_store.get(job_id)
        if not job:
            return jsonify({'error': 'Job not found'}), 404
        if job.get('user_id') != request.current_session.get('user_id'):
            return jsonify({'error': 'Not allowed to control this job'}), 403
        if not job.get('waiting_for_input'):
            return jsonify({'error': 'Job is not waiting for input'}), 400

        job['pending_input'] = user_input
        job['collected_inputs'].append(user_input)
        job['input_event'].set()

    return jsonify({'status': 'ok'})


@app.route('/api/status/<job_id>', methods=['GET'])
@require_login
def job_status(job_id):
    with job_lock:
        job = job_store.get(job_id)
    if not job:
        return jsonify({'error': 'Job not found'}), 404
    if (
        request.current_session.get('role') != 'admin'
        and job.get('user_id') != request.current_session.get('user_id')
    ):
        return jsonify({'error': 'Not allowed to view this job'}), 403

    return jsonify({
        'status': job.get('status', 'unknown'),
        'output': job.get('output', ''),
        'partial_output': job.get('partial_output', ''),
        'error': job.get('error', ''),
        'language': job.get('language', ''),
        'user': job.get('user', ''),
        'waiting_for_input': job.get('waiting_for_input', False),
    })


@app.route('/api/history', methods=['GET'])
@require_login
def history():
    jobs = filter_jobs_for_user(history_store.list_jobs(), request.current_session)
    return jsonify(jobs)


@app.route('/api/history', methods=['DELETE'])
@require_admin
def clear_history():
    history_store.clear_all()
    return jsonify({'status': 'cleared'})


if __name__ == '__main__':
    print('Nimbus Cloud Notebook IDE starting on LAN...')
    app.run(host='0.0.0.0', port=5000, debug=True)

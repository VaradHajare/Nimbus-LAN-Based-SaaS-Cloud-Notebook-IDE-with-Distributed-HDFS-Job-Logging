from flask import Flask, request, jsonify, render_template, send_from_directory
from flask_cors import CORS
import uuid
import os
import json
import time
import threading
from executor import execute_code, start_interactive_python, PYTHON_INPUT_MARKER
from hdfs_sim import HDFSSimulator

app = Flask(__name__, template_folder='../templates', static_folder='../static')
CORS(app)

hdfs = HDFSSimulator()
job_store = {}  # in-memory job status tracker
job_lock = threading.Lock()


# ── Interactive Python background reader ───────────────────────────────────────

def run_python_interactive_bg(proc, temp_path, job_id, user, code):
    """
    Reads stdout byte-by-byte from the interactive Python process.
    When \x02 (the input marker) is encountered, the job is paused
    with status='waiting' until the frontend POSTs to /api/input/<job_id>.
    """
    output_parts = []
    stderr_parts = []

    # Drain stderr in parallel to prevent pipe deadlock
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
            if not b:           # EOF – process exited
                break

            if b == PYTHON_INPUT_MARKER:
                # Process is now blocking on stdin – tell the frontend
                with job_lock:
                    job_store[job_id]['partial_output'] = ''.join(output_parts)
                    job_store[job_id]['status']          = 'waiting'
                    job_store[job_id]['waiting_for_input'] = True

                # Block until frontend sends input (5-minute user timeout)
                event = job_store[job_id]['input_event']
                event.wait(timeout=300)
                event.clear()

                with job_lock:
                    user_input = job_store[job_id].get('pending_input', '')
                    job_store[job_id]['status']          = 'running'
                    job_store[job_id]['waiting_for_input'] = False

                # Feed the user's input to the process
                try:
                    proc.stdin.write((user_input + '\n').encode('utf-8'))
                    proc.stdin.flush()
                except (BrokenPipeError, OSError):
                    break

                # Echo the input into the visible output (just like a terminal)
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

        final_output  = ''.join(output_parts)
        final_error   = ''.join(stderr_parts)
        collected_stdin = '\n'.join(job_store[job_id].get('collected_inputs', []))
        timestamp     = time.strftime('%Y-%m-%d %H:%M:%S')

        hdfs.write_job(job_id, {
            'job_id':    job_id,
            'user':      user,
            'language':  'python',
            'code':      code,
            'stdin':     collected_stdin,
            'output':    final_output,
            'error':     final_error,
            'timestamp': timestamp,
        })

        with job_lock:
            job_store[job_id]['status']          = 'done'
            job_store[job_id]['output']          = final_output
            job_store[job_id]['partial_output']  = final_output
            job_store[job_id]['error']           = final_error
            job_store[job_id]['waiting_for_input'] = False

    except Exception as e:
        with job_lock:
            job_store[job_id]['status'] = 'done'
            job_store[job_id]['error']  = str(e)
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


# ── Routes ─────────────────────────────────────────────────────────────────────

@app.route('/')
def index():
    return render_template('index.html')


@app.route('/api/run', methods=['POST'])
def run_code():
    data     = request.get_json()
    language = data.get('language', 'python')
    code     = data.get('code', '')
    user     = data.get('user', 'anonymous')
    stdin_data = data.get('stdin', '')

    if not code.strip():
        return jsonify({'error': 'No code provided'}), 400

    job_id = str(uuid.uuid4())[:8]

    if language == 'python':
        # ── Interactive Python path ──────────────────────────────
        proc, temp_path = start_interactive_python(code, job_id)

        with job_lock:
            job_store[job_id] = {
                'status':           'running',
                'output':           '',
                'partial_output':   '',
                'error':            '',
                'language':         language,
                'user':             user,
                'code':             code,
                'stdin':            '',
                'timestamp':        time.strftime('%Y-%m-%d %H:%M:%S'),
                'waiting_for_input': False,
                'input_event':      threading.Event(),
                'pending_input':    '',
                'collected_inputs': [],
            }

        thread = threading.Thread(
            target=run_python_interactive_bg,
            args=(proc, temp_path, job_id, user, code),
            daemon=True,
        )
        thread.start()

    else:
        # ── Static-stdin path (C++, Java, SQL) ──────────────────
        with job_lock:
            job_store[job_id] = {
                'status':          'running',
                'output':          '',
                'partial_output':  '',
                'error':           '',
                'language':        language,
                'user':            user,
                'code':            code,
                'stdin':           stdin_data,
                'timestamp':       time.strftime('%Y-%m-%d %H:%M:%S'),
                'waiting_for_input': False,
            }

        def run_in_background():
            result    = execute_code(language, code, job_id, stdin_data)
            output    = result.get('output', '')
            error     = result.get('error', '')
            timestamp = time.strftime('%Y-%m-%d %H:%M:%S')

            hdfs.write_job(job_id, {
                'job_id':    job_id,
                'user':      user,
                'language':  language,
                'code':      code,
                'stdin':     stdin_data,
                'output':    output,
                'error':     error,
                'timestamp': timestamp,
            })

            with job_lock:
                job_store[job_id]['status']         = 'done'
                job_store[job_id]['output']         = output
                job_store[job_id]['partial_output'] = output
                job_store[job_id]['error']          = error

        thread = threading.Thread(target=run_in_background, daemon=True)
        thread.start()

    return jsonify({'job_id': job_id, 'status': 'running'})


@app.route('/api/input/<job_id>', methods=['POST'])
def provide_input(job_id):
    """Frontend posts user input here while a Python job is waiting."""
    data       = request.get_json()
    user_input = data.get('input', '')

    with job_lock:
        job = job_store.get(job_id)
        if not job:
            return jsonify({'error': 'Job not found'}), 404
        if not job.get('waiting_for_input'):
            return jsonify({'error': 'Job is not waiting for input'}), 400

        job['pending_input'] = user_input
        job['collected_inputs'].append(user_input)
        job['input_event'].set()

    return jsonify({'status': 'ok'})


@app.route('/api/status/<job_id>', methods=['GET'])
def job_status(job_id):
    """Poll endpoint – frontend asks this until job is done."""
    with job_lock:
        job = job_store.get(job_id)
    if not job:
        return jsonify({'error': 'Job not found'}), 404

    # Return only JSON-serializable fields (exclude Event, Popen, etc.)
    return jsonify({
        'status':           job.get('status', 'unknown'),
        'output':           job.get('output', ''),
        'partial_output':   job.get('partial_output', ''),
        'error':            job.get('error', ''),
        'language':         job.get('language', ''),
        'user':             job.get('user', ''),
        'waiting_for_input': job.get('waiting_for_input', False),
    })


@app.route('/api/history', methods=['GET'])
def history():
    """Return all past job logs from HDFS."""
    jobs = hdfs.list_jobs()
    return jsonify(jobs)


@app.route('/api/history', methods=['DELETE'])
def clear_history():
    """Delete all stored jobs from HDFS."""
    hdfs.clear_all()
    return jsonify({'status': 'cleared'})


@app.route('/api/hdfs/blocks', methods=['GET'])
def hdfs_blocks():
    """Return block map for dashboard visualization."""
    return jsonify(hdfs.get_block_map())


if __name__ == '__main__':
    print("Nimbus Cloud Notebook IDE starting on LAN...")
    app.run(host='0.0.0.0', port=5000, debug=True)

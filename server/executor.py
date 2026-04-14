import subprocess
import os
import tempfile
import re

TIMEOUT = 10  # seconds before killing a job

# ── Interactive Python support ──────────────────────────────
# \x02 (STX) is written to stdout right before blocking on input().
# The backend reader thread detects this marker and pauses execution
# until the frontend sends user input via POST /api/input/<job_id>.
PYTHON_INPUT_MARKER = b'\x02'

PYTHON_INPUT_WRAPPER = '''\
import sys as _nim_sys

def input(prompt=''):
    if prompt:
        _nim_sys.stdout.write(str(prompt))
    _nim_sys.stdout.write('\\x02')
    _nim_sys.stdout.flush()
    line = _nim_sys.stdin.readline()
    return line.rstrip('\\n') if line.endswith('\\n') else line

'''

def start_interactive_python(code, job_id):
    """
    Prepend the input() shim, write to a temp file, and launch the
    process with unbuffered I/O and piped stdin/stdout/stderr.
    Returns (proc, temp_path).
    """
    wrapped = PYTHON_INPUT_WRAPPER + code
    with tempfile.NamedTemporaryFile(suffix='.py', mode='w', delete=False, encoding='utf-8') as f:
        f.write(wrapped)
        path = f.name
    proc = subprocess.Popen(
        ['python', '-u', path],   # -u: force unbuffered stdout/stderr
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    return proc, path

def execute_code(language, code, job_id, stdin_data=''):
    """
    Route code to the correct executor based on language.
    Returns a dict with 'output' and 'error' keys.
    """
    handlers = {
        'python': run_python,
        'cpp':    run_cpp,
        'java':   run_java,
        'sql':    run_sql,
    }
    handler = handlers.get(language)
    if not handler:
        return {'output': '', 'error': f'Unsupported language: {language}'}
    return handler(code, job_id, stdin_data)


def run_python(code, job_id, stdin_data=''):
    """Write code to a temp .py file and execute with python3."""
    with tempfile.NamedTemporaryFile(suffix='.py', mode='w', delete=False) as f:
        f.write(code)
        path = f.name
    try:
        result = subprocess.run(
            ['python3', path],
            input=stdin_data,
            capture_output=True, text=True, timeout=TIMEOUT
        )
        return {'output': result.stdout, 'error': result.stderr}
    except subprocess.TimeoutExpired:
        return {'output': '', 'error': 'Execution timed out (10s limit)'}
    except FileNotFoundError:
        return {'output': '', 'error': 'Python runtime not found on server.'}
    finally:
        os.unlink(path)  # always clean up temp file


def run_cpp(code, job_id, stdin_data=''):
    """
    C++ requires two steps: compile with g++, then run the binary.
    If compilation fails, we return the compiler error immediately.
    """
    with tempfile.NamedTemporaryFile(suffix='.cpp', mode='w', delete=False) as f:
        f.write(code)
        src_path = f.name
    bin_path = src_path.replace('.cpp', '')
    try:
        # Step 1: Compile
        compile_result = subprocess.run(
            ['g++', src_path, '-o', bin_path],
            capture_output=True, text=True, timeout=TIMEOUT
        )
        if compile_result.returncode != 0:
            return {'output': '', 'error': compile_result.stderr}
        # Step 2: Run binary
        run_result = subprocess.run(
            [bin_path],
            input=stdin_data,
            capture_output=True, text=True, timeout=TIMEOUT
        )
        return {'output': run_result.stdout, 'error': run_result.stderr}
    except subprocess.TimeoutExpired:
        return {'output': '', 'error': 'Execution timed out (10s limit)'}
    except FileNotFoundError:
        return {'output': '', 'error': 'C++ toolchain not installed on server. Install g++ to enable C++ execution.'}
    finally:
        os.unlink(src_path)
        if os.path.exists(bin_path):
            os.unlink(bin_path)


def run_java(code, job_id, stdin_data=''):
    """
    Java requires: extract class name from code, name the file accordingly,
    compile with javac, then run with java. Class name must match filename.
    """
    # Extract public class name from code using regex
    match = re.search(r'public\s+class\s+(\w+)', code)
    class_name = match.group(1) if match else 'Main'

    tmpdir = tempfile.mkdtemp()
    src_path = os.path.join(tmpdir, f'{class_name}.java')

    with open(src_path, 'w') as f:
        f.write(code)
    try:
        # Step 1: Compile
        compile_result = subprocess.run(
            ['javac', src_path],
            capture_output=True, text=True, timeout=TIMEOUT, cwd=tmpdir
        )
        if compile_result.returncode != 0:
            return {'output': '', 'error': compile_result.stderr}
        # Step 2: Run
        run_result = subprocess.run(
            ['java', '-cp', tmpdir, class_name],
            input=stdin_data,
            capture_output=True, text=True, timeout=TIMEOUT
        )
        return {'output': run_result.stdout, 'error': run_result.stderr}
    except subprocess.TimeoutExpired:
        return {'output': '', 'error': 'Execution timed out (10s limit)'}
    except FileNotFoundError:
        return {'output': '', 'error': 'Java not installed on server. Install JDK to enable Java execution.'}
    finally:
        import shutil
        shutil.rmtree(tmpdir, ignore_errors=True)


def run_sql(code, job_id, stdin_data=''):
    """
    SQL uses a temporary SQLite database per job.
    Each job gets a fresh DB, executes the query, returns results, then DB is deleted.
    """
    import sqlite3
    tmpdb = tempfile.mktemp(suffix='.db')
    try:
        conn = sqlite3.connect(tmpdb)
        cursor = conn.cursor()
        # Support multiple statements separated by semicolons
        statements = [s.strip() for s in code.split(';') if s.strip()]
        output_lines = []
        for stmt in statements:
            try:
                cursor.execute(stmt)
                rows = cursor.fetchall()
                if rows:
                    # Format each row as a readable line
                    for row in rows:
                        output_lines.append('\t'.join(str(c) for c in row))
                else:
                    output_lines.append(f'OK: {stmt[:40]}...' if len(stmt) > 40 else f'OK: {stmt}')
            except Exception as e:
                output_lines.append(f'Error in statement: {e}')
        conn.commit()
        conn.close()
        return {'output': '\n'.join(output_lines), 'error': ''}
    except Exception as e:
        return {'output': '', 'error': str(e)}
    finally:
        if os.path.exists(tmpdb):
            os.unlink(tmpdb)

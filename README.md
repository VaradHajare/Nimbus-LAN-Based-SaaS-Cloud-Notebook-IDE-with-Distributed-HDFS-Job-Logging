# Nimbus (A Cloud Notebook IDE)

Authenticated browser-based notebook IDE for Python, C++, Java, and SQL.

## What it does

- Runs notebook code on a shared Flask server.
- Supports Google sign-in for users.
- Supports local sign-up and login with name, email, and password.
- Supports a separate admin login for viewing and revoking active sessions.
- Keeps per-user job history in `data/job_history.json`.

## Project structure

```text
nimbus/
|-- server/
|   |-- app.py
|   |-- executor.py
|   `-- job_history.py
|-- templates/
|   `-- index.html
|-- static/
|   |-- css/style.css
|   |-- js/app.js
|   `-- img/nimbus-logo.png
|-- data/                # created at runtime
`-- requirements.txt
```

## Setup

1. Install dependencies:

```bash
pip install -r requirements.txt
```

2. Configure environment variables:

```bash
GOOGLE_CLIENT_ID=<your-google-oauth-client-id>
FLASK_SECRET_KEY=<random-secret>
NIMBUS_ADMIN_USERNAME=admin
NIMBUS_ADMIN_PASSWORD=<strong-password>
SESSION_TIMEOUT_SECONDS=1800
```

If `GOOGLE_CLIENT_ID` is not set in the environment, an admin can sign in and
save the Google OAuth client ID from the app's `Active Sessions` tab. That
value is stored in `data/app_config.json`.

3. Run the server:

```bash
cd server
python app.py
```

4. Open:

```text
http://<server-ip>:5000
```

## Authentication and sessions

- Google sign-in creates or reuses a local user record in `data/users.json`.
- Local sign-up and login work with name, email, and password and do not require any external setup.
- Active sessions are tracked in `data/sessions.json`.
- Users can inspect and revoke their own active sessions.
- Admin can inspect and revoke active sessions for all users.

## Notes

- C++ and Java execution still run directly on the host machine.
- SQL execution uses a temporary SQLite database per run.
- Change the default admin credentials before using the app on a shared network.

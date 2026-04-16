# Nimbus (A Cloud Notebook IDE)
### LAN-Based SaaS Cloud Notebook IDE with Distributed HDFS Job Logging

---

## What This Is
<img width="1897" height="972" alt="image" src="https://github.com/user-attachments/assets/1c91f9e5-e9ad-4d0e-902f-ecd977af8b2f" />

Nimbus is a self-hosted, browser-based notebook IDE that runs entirely over your local LAN.
Users open the web interface from any machine on the network, write code in Python, C++, Java,
or SQL, and execute it on the server. Every job is split into encrypted blocks and stored
across a simulated 3-node HDFS cluster.

---

## Project Structure

```
nimbus/
├── server/
│   ├── app.py          # Flask cloud controller (main server)
│   ├── executor.py     # Code execution engine (Python, C++, Java, SQL)
│   └── hdfs_sim.py     # Simulated HDFS with AES-256 block encryption
├── templates/
│   └── index.html      # Browser-based notebook IDE
├── static/
│   ├── css/style.css   # Stylesheet
│   └── js/app.js       # Frontend logic (polling, editor, tabs)
├── hdfs_sim/           # Created automatically on first run
│   ├── datanode_1/     # Simulated DataNode 1
│   ├── datanode_2/     # Simulated DataNode 2
│   ├── datanode_3/     # Simulated DataNode 3
│   ├── metadata/       # Job metadata JSON files
│   └── master.key      # AES encryption key (auto-generated)
└── requirements.txt
```

---

## Setup Instructions

### Step 1 -- Install Python dependencies
```bash
pip install -r requirements.txt
```

### Step 2 -- Make sure system tools are installed
```bash
# For C++ execution
sudo apt install g++

# For Java execution
sudo apt install default-jdk

# Python3 and SQLite are usually pre-installed
```

### Step 3 -- Run the server
```bash
cd server
python app.py
```

The server starts on port 5000 and binds to all LAN interfaces (0.0.0.0).

### Step 4 -- Open from any LAN machine
```
http://<server-ip>:5000
```
Replace `<server-ip>` with the IP address of the machine running the server.
Other students on the same LAN can open this URL in their browser -- no installation needed.

---

## How It Works

1. User writes code in the browser editor and clicks Run.
2. The Flask controller receives the code, assigns it a unique Job ID, and runs it
   in a background thread using subprocess (python3, g++, javac, sqlite3).
3. Once execution completes, the job log (code + output + metadata) is serialized to JSON,
   split into 512-byte blocks, each block is AES-256 encrypted using Fernet,
   and blocks are distributed round-robin across 3 simulated DataNodes.
4. The frontend polls /api/status/<job_id> every 500ms until the job is marked done,
   then displays the output.
5. The HDFS Blocks tab shows a live view of which blocks are stored on which DataNode.

---

## Key Design Decisions

- Block size is set to 512 bytes intentionally so even small job logs visibly split
  across multiple blocks and nodes, demonstrating the HDFS concept clearly.
- Each block is encrypted independently, so even if one block is stolen, it reveals
  nothing without the master key.
- The round-robin distribution means blocks from a single job are spread across all
  three DataNodes, exactly as real HDFS distributes data.
- SQLite is used for SQL execution -- each job gets a fresh temporary database that
  is deleted after the query runs, preventing data leakage between users.

---

## Limitations 

- C++ and Java code runs directly on the server without sandboxing. For a real
  deployment, Docker containers would be used to isolate execution.
- The master AES key is stored in a local file. In production, a key management
  service would handle this.
- No user authentication beyond a simple name field. Adding Flask-Login would
  be the next step for a production system.

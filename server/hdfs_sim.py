import os
import json
import hashlib
from cryptography.fernet import Fernet

# Base directory that simulates the HDFS cluster
# Three subdirectories act as three separate DataNodes
HDFS_BASE = os.path.join(os.path.dirname(__file__), '..', 'hdfs_sim')
DATANODES = ['datanode_1', 'datanode_2', 'datanode_3']
METADATA_DIR = os.path.join(HDFS_BASE, 'metadata')
KEY_FILE = os.path.join(HDFS_BASE, 'master.key')

BLOCK_SIZE = 512  # bytes -- small size so even tiny job logs get split into multiple blocks


class HDFSSimulator:
    """
    Simulates a 3-node HDFS cluster using local directories.

    Each DataNode is a folder. Blocks are distributed round-robin
    across nodes. Each block is AES-encrypted before being written.
    A metadata JSON file tracks block order, node location, and keys.
    """

    def __init__(self):
        self._setup_directories()
        self.key = self._load_or_create_key()
        self.fernet = Fernet(self.key)
        self.block_counter = 0  # round-robin counter for node selection

    def _setup_directories(self):
        """Create DataNode folders and metadata folder if they don't exist."""
        os.makedirs(METADATA_DIR, exist_ok=True)
        for node in DATANODES:
            os.makedirs(os.path.join(HDFS_BASE, node), exist_ok=True)

    def _load_or_create_key(self):
        """
        Load existing AES key or generate a new one.
        The key is stored in master.key -- in production this would be
        in a secure key management system, but for a lab demo this is fine.
        """
        if os.path.exists(KEY_FILE):
            with open(KEY_FILE, 'rb') as f:
                return f.read()
        key = Fernet.generate_key()
        with open(KEY_FILE, 'wb') as f:
            f.write(key)
        return key

    def _split_into_blocks(self, data: bytes):
        """
        Split raw bytes into fixed-size blocks.
        The last block may be smaller than BLOCK_SIZE -- that is fine,
        just like how HDFS handles partial last blocks.
        """
        return [data[i:i + BLOCK_SIZE] for i in range(0, len(data), BLOCK_SIZE)]

    def _select_node(self):
        """Round-robin node selection -- distributes blocks evenly across DataNodes."""
        node = DATANODES[self.block_counter % len(DATANODES)]
        self.block_counter += 1
        return node

    def write_job(self, job_id: str, job_data: dict):
        """
        Serialize job data to JSON, split into blocks, encrypt each block,
        write blocks to DataNodes, and save metadata.
        """
        raw = json.dumps(job_data, indent=2).encode('utf-8')
        blocks = self._split_into_blocks(raw)

        block_metadata = []
        for i, block in enumerate(blocks):
            encrypted = self.fernet.encrypt(block)        # AES encrypt the block
            node = self._select_node()                    # pick a DataNode
            block_id = f'{job_id}_block_{i:04d}'          # unique block filename
            block_path = os.path.join(HDFS_BASE, node, block_id)

            with open(block_path, 'wb') as f:
                f.write(encrypted)

            block_metadata.append({
                'block_id': block_id,
                'sequence': i,
                'node': node,
                'size': len(block),
            })

        # Save metadata JSON so we know how to reassemble later
        meta = {
            'job_id': job_id,
            'total_blocks': len(blocks),
            'blocks': block_metadata,
        }
        meta_path = os.path.join(METADATA_DIR, f'{job_id}.json')
        with open(meta_path, 'w') as f:
            json.dump(meta, f, indent=2)

    def read_job(self, job_id: str) -> dict:
        """
        Reassemble a job from its blocks: read each block from its DataNode,
        decrypt it, concatenate in sequence order, and parse JSON.
        """
        meta_path = os.path.join(METADATA_DIR, f'{job_id}.json')
        if not os.path.exists(meta_path):
            return {}

        with open(meta_path) as f:
            meta = json.load(f)

        # Sort blocks by sequence to ensure correct reassembly order
        blocks_sorted = sorted(meta['blocks'], key=lambda b: b['sequence'])
        raw_data = b''
        for block_info in blocks_sorted:
            block_path = os.path.join(HDFS_BASE, block_info['node'], block_info['block_id'])
            with open(block_path, 'rb') as f:
                encrypted = f.read()
            raw_data += self.fernet.decrypt(encrypted)  # decrypt each block

        return json.loads(raw_data.decode('utf-8'))

    def list_jobs(self) -> list:
        """Return all stored jobs sorted newest-first by timestamp."""
        jobs = []
        for fname in os.listdir(METADATA_DIR):
            if fname.endswith('.json'):
                job_id = fname.replace('.json', '')
                job_data = self.read_job(job_id)
                if job_data:
                    jobs.append(job_data)
        # Sort by the timestamp field stored in each job record so the
        # order is deterministic regardless of filename / UUID ordering.
        jobs.sort(key=lambda j: j.get('timestamp', ''), reverse=True)
        return jobs

    def clear_all(self):
        """Delete every block file and metadata file, resetting the cluster."""
        for node in DATANODES:
            node_path = os.path.join(HDFS_BASE, node)
            for fname in os.listdir(node_path):
                os.remove(os.path.join(node_path, fname))
        for fname in os.listdir(METADATA_DIR):
            if fname.endswith('.json'):
                os.remove(os.path.join(METADATA_DIR, fname))
        self.block_counter = 0

    def get_block_map(self) -> dict:
        """
        Return a summary of how blocks are distributed across DataNodes.
        Used by the dashboard to visualize the HDFS block layout.
        """
        block_map = {node: [] for node in DATANODES}
        for node in DATANODES:
            node_path = os.path.join(HDFS_BASE, node)
            for fname in os.listdir(node_path):
                block_map[node].append(fname)
        return block_map

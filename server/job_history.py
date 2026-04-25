import os


class JobHistoryStore:
    def __init__(self, path, read_json_file, write_json_file):
        self.path = path
        self._read_json_file = read_json_file
        self._write_json_file = write_json_file
        os.makedirs(os.path.dirname(self.path), exist_ok=True)

    def _load(self):
        return self._read_json_file(self.path, {'jobs': []})

    def _save(self, data):
        self._write_json_file(self.path, data)

    def write_job(self, job_data):
        data = self._load()
        jobs = [item for item in data['jobs'] if item.get('job_id') != job_data.get('job_id')]
        jobs.append(job_data)
        jobs.sort(key=lambda item: item.get('timestamp', ''), reverse=True)
        data['jobs'] = jobs
        self._save(data)

    def list_jobs(self):
        data = self._load()
        jobs = data.get('jobs', [])
        jobs.sort(key=lambda item: item.get('timestamp', ''), reverse=True)
        return jobs

    def clear_all(self):
        self._save({'jobs': []})

# ingest-job

Loads the nightly meter export into Postgres. The export is one CSV file of 6 to 9 GB with about 90 million rows, and the job runs in a container with 2 GB of memory. The job must finish before 06:00; it starts at 02:00.

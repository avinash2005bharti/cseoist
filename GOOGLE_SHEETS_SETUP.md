# Google Sheets setup and sync

This guide configures the CampusFlow backend to write consideration and leave records to Google Sheets and backfill existing database records.

## Recommended: local Google user credentials (no service-account key)

Use this option when your organization blocks service-account key creation. It authenticates as your Google user, so that user must have Editor access to each spreadsheet.

1. If a service-account private key was previously shared in chat, revoke it in Google Cloud Console under **IAM & Admin → Service Accounts → [sync service account] → Keys**. Do not create another key if organization policy blocks it.
2. Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) if it is not already installed.
3. In a PowerShell terminal, authenticate the Google user who has Editor access to the spreadsheet:

   ```powershell
   gcloud auth application-default login --scopes=https://www.googleapis.com/auth/spreadsheets
   ```

   Complete the browser sign-in with that Google account. This saves local Application Default Credentials outside the repository.
4. In `backend/.env`, set:

   ```dotenv
   GOOGLE_SHEETS_AUTH_MODE=application-default
   ```

   The JSON key path is ignored in this mode. Do not copy credentials into the repository or paste them into chat.

## Alternative: service-account JSON key

Use this only if your organization's policy permits key creation. In Google Cloud Console, open **IAM & Admin → Service Accounts**, select the sync service account, then **Keys → Add key → Create new key → JSON**. Save the downloaded file at:

```text
backend\secrets\google-service-account.json
```

Set `GOOGLE_SHEETS_AUTH_MODE=service-account` in `backend/.env`. The backend defaults to the path above through `GOOGLE_SERVICE_ACCOUNT_KEY_PATH`. The `backend/secrets/` directory is ignored by Git; never commit the JSON file.

For production, prefer Workload Identity Federation or service-account impersonation over long-lived service-account keys. Do not weaken an organization policy without approval from its administrator.

## Enable the Google Sheets API and grant access

In the Google Cloud project, open **APIs & Services → Library**, find **Google Sheets API**, and enable it if it is not already enabled.

- With **Application Default Credentials**, share each spreadsheet with the Google user used during `gcloud auth application-default login` and grant **Editor** access.
- With **service-account JSON**, share each spreadsheet with the JSON file's `client_email` and grant **Editor** access. Never copy or share its `private_key`.

## Check spreadsheet IDs

Open `backend/.env`. The Considerations spreadsheet can use either:

- `GOOGLE_SHEETS_CONSIDERATIONS_SPREADSHEET_ID`, or
- the existing backward-compatible `GOOGLE_SHEETS_SPREADSHEET_ID`.

The spreadsheet ID is the part of its URL between `/d/` and `/edit`; do not paste the full URL.

The Leave spreadsheet ID is optional if you only want to sync Considerations:

```dotenv
GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID=
```

Set it when the Leave spreadsheet is ready. The backfill script syncs whichever spreadsheet IDs are configured and explicitly skips an unconfigured type.

After changing `.env`, restart the backend so automatic syncs use the updated settings.

## Synchronization and quota handling

The backend writes through a MongoDB-backed synchronization queue. Consideration, leave, section-tab setup, and scheduled reconciliation work is persisted before processing, so jobs survive backend restarts and repeated events for the same record are coalesced. Google Sheets writes are shared across backend instances through a MongoDB rolling-window limiter capped at 40 requests per minute; HTTP 429 responses honor `Retry-After` when supplied and otherwise use bounded exponential backoff. Jobs that exhaust their retries remain visible in the queue as dead-letter records with the last error.

Approval and rejection changes are committed to MongoDB independently of Google Sheets. Sheets outages therefore do not reverse decisions; the queued sync retries and the nightly consideration reconciliation remains available. Sheet updates batch rows and only write changed or missing records. The backfill command queues reconciliation jobs and waits for them to finish.

## Backfill existing records

From the repository root, run:

```powershell
npm --prefix backend run sync:google-sheets
```

The command connects to the configured MongoDB database and copies existing records into each configured spreadsheet.

## Expected result

The consideration spreadsheet gets:

- `All Sections` and semester/section tabs such as `V-A` or `VII-B` — HOD-approved requests that cover the current date in IST.
- Date tabs named `YYYY-MM-DD` — approved requests for that date, grouped under large semester/section headings. Multi-day requests appear on every relevant date tab.

Each date tab repeats the column headings for each semester/section group. Group titles are centered on one line at 16pt. The `Periods Applied` column lists selected periods such as `P1, P2, P3` (older records without period selections show `Not recorded`); roll number, application type, and event-date columns have wider minimum widths. Other columns and row heights adjust to their content, and long descriptions wrap. New approvals and review updates sync automatically; the current-day section tabs are also refreshed nightly at 12:01 AM IST.

Configured leave spreadsheets continue to use their existing leave-record layout.

The existing `Sheet1` tab is intentionally preserved as an archive; it is not overwritten or removed. Refresh the Google Sheets page and look for the new tabs along the bottom. Older database records without a saved class snapshot are assigned to the student's current class during backfill.

## Troubleshooting

- **Authentication error:** confirm `GOOGLE_SHEETS_AUTH_MODE` matches the chosen method. For ADC, repeat `gcloud auth application-default login` and use the same Google user that has Editor access.
- **`ENOENT` for the JSON file:** confirm service-account mode is selected and the file is named `google-service-account.json` in `backend\secrets\`.
- **403 or permission denied:** confirm the Sheets API is enabled and the spreadsheet is shared with the authenticated user or service account as an Editor.
- **Only `Sheet1` is visible:** confirm the backfill command completed successfully, then refresh the spreadsheet. `Sheet1` remains, but new tabs should appear beside it.
- **Leave records were skipped:** set `GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID` and rerun the command.

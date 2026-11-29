# Uploading recordings to S3

A finished recording can be uploaded to **your own** S3 bucket and shared with a presigned link
([#174](https://github.com/nolanmak/tabagent/issues/174), spec RD9, RD10, RD12 in
[specs/session-replay.md](specs/session-replay.md)).

TabAgent runs the AWS CLI (`aws`) for this. It never uses an SDK, never reads or stores AWS keys, and
never puts a secret in a command line. The CLI signs requests with whatever you already use: a
profile, `aws sso login`, MFA, or environment credentials.

## Setup

```bash
aws configure sso                                  # or `aws configure`; once
tabagent config replay.s3.bucket my-replays        # required
tabagent config replay.s3.profile work-sso         # optional; default: the CLI's default chain
tabagent config replay.s3.region us-east-1         # optional
tabagent config replay.s3.prefix tabagent          # optional; default "tabagent"
tabagent config replay.s3.sse aws:kms              # aws:kms (default) or AES256
tabagent config replay.s3.kmsKeyId alias/replays   # optional; only used with aws:kms
tabagent config replay.s3.auto on                  # optional; upload each recording when it ends
tabagent config replay.s3                          # show the section
```

`off` (or `default`) resets a key. Values are checked when you set them: bucket names follow the S3
naming rules, the prefix is normalised (no leading slash, no `.` or `..` segments), and profile,
region and KMS key ids can't start with `-`.

## Upload and share

```bash
tabagent recordings upload <id> [--force] [--json]
tabagent recordings share <id> [--expires 1h..7d] [--json]   # default 24h
```

The Replay page's **Upload to S3** button does the same as `upload` without `--force`. With
`replay.s3.auto on`, the bridge uploads each recording when it ends (audited with caller `auto`;
refusals and failures are logged to the bridge log and recorded in `upload.json`).

`share` presigns the recording's `replay.zip` and `manifest.json`. Anyone with a link can download
that object until it expires (at most 7 days). Open `replay.zip` with **Import** on the Replay page.

## What runs

For a recording at `~/.tabagent/recordings/<sessionId>/<recordingId>/`, with key `K` (below):

```text
aws s3api get-public-access-block --bucket B --output json [--profile P] [--region R]   # first upload to B only
aws s3 cp --recursive <dir> s3://B/K/ --exclude manifest.json --exclude upload.json --exclude replay.zip \
    --no-follow-symlinks --sse aws:kms [--sse-kms-key-id ID] [--profile P] [--region R] --only-show-errors
aws s3 cp <tmp>/replay.zip s3://B/K/replay.zip --sse aws:kms [...] --only-show-errors
aws s3 cp <dir>/manifest.json s3://B/K/manifest.json --sse aws:kms [...] --only-show-errors
aws s3 presign s3://B/K/replay.zip --expires-in N [--profile P] [--region R]               # share
aws s3 presign s3://B/K/manifest.json --expires-in N [--profile P] [--region R]            # share
```

Every copy passes `--sse`. No command ever passes `--acl`, so objects are never made public.

## S3 layout (for dashboards)

```text
<prefix>/runs/<runId>/<recordingId>/       a recording tagged with a run id (RD12)
<prefix>/sessions/<sessionId>/<recordingId>/   otherwise
    manifest.json   steps.jsonl   frames/…   motion/…   replay.zip
```

`manifest.json` is uploaded **last**. A dashboard that lists `…/manifest.json` objects only sees
recordings whose other files are all in place. A failed upload leaves no `manifest.json` behind.

## Upload state

After each attempt the bridge writes `upload.json` next to `manifest.json` (it is never uploaded):

```json
{ "state": "uploaded", "s3Uri": "s3://B/K/", "bucket": "B", "key": "K", "at": "2026-11-28T12:00:00.000Z", "bytes": 48213, "zipBytes": 40100 }
```

`state` is `uploaded` or `failed`; a failed attempt also has `error`. `tabagent recordings list --json`
reports it as `upload: {state, s3Uri, at, bytes, error?}` on each recording. `share` uses the bucket and
key from this file, so changing `replay.s3.prefix` later doesn't break links to older uploads.

## Safety rules

- **Masking (RD10).** A recording is refused if its manifest's `maskingVersion` is older than the
  current masking version, or if `maskingFailed` is set. Only `--force` on the command line uploads
  it anyway; the Replay page button and agents can't.
- **Public access.** Before the first upload to a bucket, TabAgent reads its public-access block and
  warns (doesn't fail) unless all four settings are on. A bucket that isn't fully blocked is checked
  again on every upload.
- **Agents (RD11).** There is no tool to upload, share or delete recordings. The button sends
  `recording.upload` on the paired extension socket only.
- **Audit.** Each attempt writes a `recording.upload` event (`id`, `bucket`, `keyPrefix`, `bytes`,
  `outcome`), and each share a `recording.share` event (`id`, `bucket`, `keyPrefix`, `expiresInSec`).
  Never recording content, never a URL.

## For the Replay page (R2)

The bridge advertises the `recording.upload` feature in `welcome`. When the extension advertises it
too, the page can send:

```json
{ "type": "recording.upload", "id": "<request id>", "recordingId": "<id>" }
```

and gets back:

```json
{ "type": "recording.uploaded", "id": "<request id>", "ok": true,
  "result": { "id": "<id>", "s3Uri": "s3://B/K/", "bytes": 48213, "zipBytes": 40100, "warnings": [] } }
```

or `ok: false` with `error: {code, message, hint?}`: `PERMISSION_DENIED` (masking refusal; the hint
says to use the CLI's `--force`), `NOT_FOUND`, `BAD_REQUEST` (no bucket set), `UNSUPPORTED` (no AWS
CLI), `TAB_BUSY` (already uploading) or `INTERNAL` (the CLI failed). Show `warnings` to the user.
Schemas: `RecordingUploadSchema` / `RecordingUploadedSchema` in `@tabagent/protocol`.

## Optional manual run against a real bucket

The automated tests use a stub `aws`. To check a real bucket once:

1. Create a private bucket with all four Block Public Access settings on, and SSE-KMS as its default.
2. `aws sso login --profile <p>` (or any credentials that can `s3:PutObject` and `s3:GetObject` on it).
3. `tabagent config replay.s3.bucket <bucket>` and `tabagent config replay.s3.profile <p>`.
4. Record a short session, then `tabagent recordings upload <id>`. Expect no warning.
5. `aws s3 ls --recursive s3://<bucket>/tabagent/ --profile <p>`: the recording's files, `replay.zip`
   and `manifest.json` are under `sessions/<sessionId>/<id>/` (or `runs/<runId>/<id>/`).
6. `aws s3api head-object --bucket <bucket> --key <key>/manifest.json --profile <p>`: `ServerSideEncryption`
   is `aws:kms`.
7. `tabagent recordings share <id> --expires 1h`, then `curl -sI '<zip url>'` returns 200; an
   unsigned `curl -sI https://<bucket>.s3.amazonaws.com/<key>/replay.zip` returns 403.
8. `tabagent audit tail` shows `recording.upload` and `recording.share` without any URL.

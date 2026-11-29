# Mark publishing repair (November 29, 2026)

Production runtime is the existing lir_video_agent integration. The mark-runtime folder preserves the installed publisher, approval poller, analytics monitor and repair checks. It contains no credentials.

Use Publish-LivingNewsletter.ps1 with the actual signed ApprovalSlackReceipt, exact ApprovedSha256, HtmlPath, Subject and Monday 20:00:00 ScheduleEastern. ValidateOnly rechecks live Slack approval without creating a campaign. PreflightPath records current account timezone, authenticated sender domain, verified Living-only membership and duplicate-slot checks. PrepareOnly can create/read the exact approved draft while timezone verification is unavailable; it never schedules.

Keep the publisher ledger and campaign ID. Resume the same draft after an error. Ambiguous creation is held for reconciliation; never delete its state to create a second draft. Only the schedule endpoint is used; no send-now endpoint exists.

Only Mark's isolated worker was restarted. Approved and white_check_mark do not need mentions. Signed artifact and human verification remain mandatory. The new reaction poller uses explicit host events with real signed evidence, not fabricated human messages. Sender analytics caches completed campaigns for six hours and pending ones for fifteen minutes. Retry-After is saved beside the Sender credential and respected across clients and restarts.

Repair test command (existing runtime): .venv/Scripts/python.exe -m unittest test_mark_repairs test_local_slack_worker test_slack_approvals test_sender_campaign_monitor

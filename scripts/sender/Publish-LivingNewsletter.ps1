param(
 [Parameter(Mandatory=$true)][string]$HtmlPath,
 [Parameter(Mandatory=$true)][string]$Subject,
 [string]$ApprovalEmailId='',
 [Parameter(Mandatory=$true)][string]$ApprovalSlackReceipt,
 [Parameter(Mandatory=$true)][string]$ApprovedSha256,
 [Parameter(Mandatory=$true)][string]$ScheduleEastern,
 [string]$Preheader='',
 [string]$PreflightPath='',
 [switch]$PrepareOnly,
 [switch]$ValidateOnly
)
$ErrorActionPreference='Stop'
$markRoot='C:\Users\benja\Documents\Codex\2026-09-05\google-drive-plugin-google-drive-openai\integrations\lir_video_agent'
$publishArgs=@((Join-Path $markRoot 'sender_newsletter_publisher.py'),'--html',$HtmlPath,'--subject',$Subject,'--receipt',$ApprovalSlackReceipt,'--sha256',$ApprovedSha256,'--schedule',$ScheduleEastern,'--preheader',$Preheader)
if($PrepareOnly){$publishArgs+='--prepare-only'}
if($ValidateOnly){$publishArgs+='--validate-only'}else{$publishArgs+=@('--preflight',$PreflightPath)}
& (Join-Path $markRoot '.venv\Scripts\python.exe') @publishArgs
if($LASTEXITCODE -ne 0){throw 'Sender publisher stopped. Preserve the existing draft/state and resolve the reported prerequisite before retrying.'}

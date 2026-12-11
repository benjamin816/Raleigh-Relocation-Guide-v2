/**
 * Call Me chooser receiver guard. Install in intake only after the mail runner
 * and team sender have been independently verified. No I/O in this file.
 */
function lirValidatePopupContactV1_(raw, lead, split, now) {
  if (!raw || !lead || lead.lead_type !== 'requested_contact' ||
      lead.requested_contact_source !== 'home_call_me_popup' ||
      raw.sms_consent_notice !== 'lir-direct-request-text-v5' ||
      raw.sms_consent_form !== 'requested_contact_popup' || !split || split.isForm !== true ||
      !/^[A-Za-z0-9-]{10,80}$/.test(String(lead.submission_id || '')) ||
      raw.submission_id !== lead.submission_id || !Number.isFinite(now)) return null;
  var phone = String(lead.phone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  var email = String(lead.email || '').trim().toLowerCase();
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(phone) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  var choice = raw.popup_contact_preference;
  var receipt = { version: 'lir-popup-choice-v1', choice: choice, at: new Date(now).toISOString() };
  if ((choice === 'call' || choice === 'text') && split.sms === true && raw.popup_ack_channel === 'sms') {
    receipt.acknowledgeBy = 'sms';
    return receipt;
  }
  if (choice !== 'email' || split.sms || raw.sms_opt_in !== false || raw.popup_ack_channel !== 'email') return null;
  receipt.acknowledgeBy = 'email';
  receipt.allowFollowupText = raw.popup_followup_sms_opt_in === true &&
    raw.popup_followup_sms_notice === 'lir-popup-email-followup-sms-v1' &&
    raw.popup_followup_sms_copy === 'Optional: Living in Raleigh LLC may text me about this request. My acknowledgment will still be by email. Msg & data rates may apply. Reply STOP to opt out or HELP for help.';
  return receipt;
}

/**
 * Prepare a single acknowledgment for an email-choice receipt. The caller must
 * supply the authenticated sending aliases and a server-issued intake receipt
 * loaded from the saved row, never a receipt from the browser request.
 * The outbound dispatcher must claim this key durably before attempting to send.
 */
function lirPreparePopupTeamEmailV1_(lead, trustedReceipt, verifiedAliases, cutover, now) {
  var sender = 'livinginraleighteam@gmail.com';
  if (!lead || !trustedReceipt || trustedReceipt.version !== 'lir-popup-choice-v1' ||
      trustedReceipt.choice !== 'email' || trustedReceipt.acknowledgeBy !== 'email' ||
      lead.lead_type !== 'requested_contact' || lead.requested_contact_source !== 'home_call_me_popup' ||
      !Array.isArray(verifiedAliases) || !verifiedAliases.includes(sender)) return null;
  var at = Date.parse(trustedReceipt.at);
  if (![at, cutover, now].every(Number.isFinite) || at < cutover || at > now || now-at > 3600000) return null;
  var id = String(lead.submission_id || '');
  if (!/^[A-Za-z0-9-]{10,80}$/.test(id)) return null;
  var address = String(lead.email || '').trim().toLowerCase();
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(address)) return null;
  var first = String(lead.first_name || '').trim().replace(/\s+/g, ' ').slice(0, 50);
  if (!first || /[<>]/.test(first)) first = '';
  return { key: 'call-me-ack-email-v1:' + id, from: sender, name: 'Living in Raleigh Team', to: address,
    subject: 'Your Move to Raleigh NC',
    body: (first ? 'Hey ' + first + '!' : 'Hey there!') +
      '\n\nThis is the Living in Raleigh Team. We saw you requested we email you while browsing our website today.\n\nWhen’s a good time today or tomorrow for a quick introduction call?\n\nThe Living in Raleigh Team\n919-737-7896' };
}

/**
 * Dispatch under the existing doPost lock, only after the intake row and its
 * server receipt have saved. Duplicate intake IDs return before this step.
 * A durable claim goes in the stored row before external I/O; an uncertain
 * send is intentionally never retried. State below concerns the lead email
 * only and does not replace the separate internal intake notification.
 */
function lirDispatchPopupTeamEmailV1_(lead, receipt, cutover, deps) {
  if (!receipt || receipt.acknowledgeBy !== 'email') return 'not_applicable';
  var now = deps.now();
  var plan = lirPreparePopupTeamEmailV1_(lead, receipt, deps.aliases(), cutover, now);
  if (!plan) return 'held';
  if (!deps.claim(plan.key)) return 'duplicate';
  try {
    deps.send(plan);
  } catch (_) {
    deps.finish('uncertain');
    return 'uncertain';
  }
  deps.finish('sent');
  return 'sent';
}

/**
 * Receiver integration points (stage only):
 * 1. Immediately after the existing v5 validator, before appendLead_,
 *    clear client-controlled state and write the verified receipt into raw.
 * 2. After appendLead_, inside the same lock, dispatch only fresh email choices.
 *    Leave the existing internal notification and all retry loops unchanged.
 */
function lirStampPopupChoiceV1_(raw, lead, split, now) {
  delete raw.popup_choice_server_receipt;
  delete raw.popup_ack_email_server_status;
  delete raw.popup_ack_email_server_key;
  var receipt = lirValidatePopupContactV1_(raw, lead, split, now);
  if (receipt) raw.popup_choice_server_receipt = receipt;
  return receipt;
}

function lirRunSavedPopupAcknowledgmentV1_(sheet, rowNumber, lead, raw) {
  var receipt = raw.popup_choice_server_receipt;
  if (!receipt || receipt.acknowledgeBy !== 'email') return 'not_applicable';
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('LIR_POPUP_ACK_EMAIL_ENABLED') !== 'ON') return 'off';
  var cutover = Date.parse(props.getProperty('LIR_POPUP_ACK_EMAIL_CUTOVER') || '');
  if (!Number.isFinite(cutover)) return 'held';
  var col = headerIndexes_(sheet).raw_json;
  if (!Number.isInteger(col) || col < 0) return 'held';
  var cell = sheet.getRange(rowNumber, col + 1);
  var claimKey;
  function stored() {
    var data = JSON.parse(String(cell.getValue()));
    if (data.submission_id !== lead.submission_id ||
        JSON.stringify(data.popup_choice_server_receipt) !== JSON.stringify(receipt)) throw new Error('Popup receipt readback mismatch.');
    return data;
  }
  function save(data) { cell.setValue(JSON.stringify(data)); SpreadsheetApp.flush(); }
  return lirDispatchPopupTeamEmailV1_(lead, receipt, cutover, {
    now: function () { return Date.now(); },
    aliases: function () { return GmailApp.getAliases(); },
    claim: function (key) {
      var data = stored();
      if (data.popup_ack_email_server_status || data.popup_ack_email_server_key) return false;
      data.popup_ack_email_server_key = key;
      data.popup_ack_email_server_status = 'claimed';
      save(data);
      var readback = stored();
      if (readback.popup_ack_email_server_key !== key || readback.popup_ack_email_server_status !== 'claimed') return false;
      claimKey = key;
      return true;
    },
    send: function (mail) {
      GmailApp.sendEmail(mail.to, mail.subject, mail.body, { from: mail.from, name: mail.name, replyTo: mail.from });
    },
    finish: function (status) {
      var data = stored();
      if (data.popup_ack_email_server_key !== claimKey || data.popup_ack_email_server_status !== 'claimed') return;
      data.popup_ack_email_server_status = status;
      save(data);
    }
  });
}

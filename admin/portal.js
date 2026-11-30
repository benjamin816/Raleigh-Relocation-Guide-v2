(function () {
  'use strict';
  var endpoint = 'https://script.google.com/macros/s/AKfycbysLAettKRWslMW8YgG3BxftA2eBL_gsZFdK70bN7B3xu-aG_stqdNqg3jYBB5aqoMa2g/exec';
  var relayEndpoint = window.RALEIGH_BOOKING_RELAY_URL || '';
  var protocol = 'raleigh-chat-booking-v1';
  var credential = sessionStorage.getItem('lirAdminCredential') || '';
  try {
    var remembered = JSON.parse(localStorage.getItem('lirAdminSession') || 'null');
    if (remembered && remembered.expiresAt > Date.now() && /^ps1\.[a-f0-9]{64}$/.test(remembered.token)) {
      credential = remembered.token; sessionStorage.setItem('lirAdminCredential', credential);
    } else localStorage.removeItem('lirAdminSession');
  } catch (_) {}
  var recoveringSignIn = false;
  var bridge, pendingAction, armedTransfer;
  var $ = function (id) { return document.getElementById(id); };
  var viewerEmail = '', pendingLoads = {};
  function snapshotKey(kind) { return 'lirPortalSnapshot:v3:' + viewerEmail + ':' + kind; }
  function savedSnapshot(kind) {
    try { var value = JSON.parse(localStorage.getItem(snapshotKey(kind)) || 'null');
      return value && Date.now() - value.savedAt < 7 * 86400000 ? value.result : null;
    } catch (_) { return null; }
  }
  function loadSnapshot(kind, request, render, indicator) {
    var owner = viewerEmail, cacheKey = snapshotKey(kind), saved = savedSnapshot(kind), label = $(indicator);
    if (saved) render(saved);
    if (pendingLoads[kind]) return pendingLoads[kind];
    label.textContent = 'Updating…'; label.className = 'updating';
    pendingLoads[kind] = request().then(function (result) {
      if (viewerEmail !== owner) return;
      try { localStorage.setItem(cacheKey, JSON.stringify({ savedAt: Date.now(), result: result })); } catch (_) {}
      render(result);
      if (kind.indexOf('analytics-') === 0 && kind !== 'analytics-' + $('analytics-range').value) return;
      label.textContent = 'Updated ' + new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(new Date(result.generatedAt || Date.now()));
      label.className = 'update-status';
    }).catch(function (error) {
      if (viewerEmail !== owner) return;
      if (kind.indexOf('analytics-') === 0 && kind !== 'analytics-' + $('analytics-range').value) return;
      label.className = 'warning';
      label.textContent = (saved ? 'Showing the last saved view. Update unavailable: ' : 'Data unavailable: ') + error.message;
    }).finally(function () { delete pendingLoads[kind]; });
    return pendingLoads[kind];
  }
  function pageName(path) {
    var names = { '/': 'Home page', '/consult/': 'Consult page', '/buy/': 'Buy page', '/sell/': 'Sell page',
      '/quiz/': 'Suburb quiz landing page', '/2026/': 'Relocation guide landing page', '/learning-center/': 'Learning Center' };
    if (names[path]) return names[path];
    return path.split('/').filter(Boolean).pop().replace(/-/g, ' ').replace(/\b\w/g, function (letter) { return letter.toUpperCase(); });
  }
  function duration(seconds) {
    if (seconds == null) return 'Not available';
    var rounded = Math.round(seconds); return Math.floor(rounded / 60) + 'm ' + rounded % 60 + 's';
  }
  function randomId() { return Array.from(crypto.getRandomValues(new Uint8Array(24)), function (n) { return n.toString(16).padStart(2, '0'); }).join(''); }
  function status(message) { $('portal-status').textContent = message || ''; }
  function connect() {
    if (bridge) return bridge.ready;
    var channel = randomId(), pending = {}, frame = document.createElement('iframe');
    frame.credentialless = true; frame.hidden = true; frame.title = 'Private portal service'; frame.src = endpoint + '?channel=' + channel;
    var resolveReady, rejectReady;
    var ready = new Promise(function (resolve, reject) { resolveReady = resolve; rejectReady = reject; });
    bridge = { ready: ready, channel: channel, pending: pending, source: null, origin: null };
    window.addEventListener('message', function (event) {
      if (!/^(?:https:\/\/script\.google\.com|https:\/\/[^/]+\.googleusercontent\.com)$/.test(event.origin) || !event.data ||
          event.data.protocol !== protocol || event.data.channel !== channel) return;
      if (event.data.ready) { bridge.source = event.source; bridge.origin = event.origin; resolveReady(); return; }
      var request = pending[event.data.requestId];
      if (!request || bridge.source !== event.source) return;
      clearTimeout(request.timer); delete pending[event.data.requestId];
      event.data.error ? request.reject(new Error(event.data.error)) : request.resolve(event.data.result);
    });
    document.body.appendChild(frame);
    setTimeout(function () { if (!bridge.source) rejectReady(new Error('The portal service did not respond.')); }, 15000);
    return ready;
  }
  function call(method, args) {
    if (relayEndpoint) return fetch(relayEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: method, args: args || [] }), cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('The portal service is unavailable.');
      return response.json();
    }).then(function (message) { if (!message.ok) throw new Error(message.error || 'The portal request failed.'); return message.result; });
    return connect().then(function () { return new Promise(function (resolve, reject) {
      var id = randomId();
      var timer = setTimeout(function () { delete bridge.pending[id]; reject(new Error('The portal request timed out.')); }, 45000);
      bridge.pending[id] = { resolve: resolve, reject: reject, timer: timer };
      bridge.source.postMessage({ protocol: protocol, channel: bridge.channel, requestId: id,
        method: method, args: args || [] }, bridge.origin);
    }); });
  }
  function admin(action, data) {
    var sentCredential = credential;
    return call('admin', [sentCredential, action, data || {}]).catch(function (error) {
      if (credential === sentCredential && /sign.in|not authorized|authorization expired/i.test(error.message) && !recoveringSignIn) {
        recoveringSignIn = true; signOut();
        $('signin-status').textContent = 'Please confirm your Google account to continue.';
        if (window.google && google.accounts && google.accounts.id) google.accounts.id.prompt();
      }
      throw error;
    });
  }
  function unlock(result) {
    viewerEmail = result.viewer.email.toLowerCase();
    if (result.session && result.session.token) {
      credential = result.session.token;
      try { localStorage.setItem('lirAdminSession', JSON.stringify(result.session)); } catch (_) {}
    }
    sessionStorage.setItem('lirAdminCredential', credential);
    recoveringSignIn = false; $('signout').hidden = false;
    $('signin').hidden = true; $('workspace').hidden = false;
    $('account').textContent = result.viewer.email;
    var scheduleFrame = document.querySelector('#schedule iframe');
    if (scheduleFrame) scheduleFrame.src = '/admin/consult/?portal=1&v=20261103-calendars2';
    if (location.hash === '#appointments') selectTab('appointments');
    else if (location.hash === '#analytics') selectTab('analytics');
    else if (location.hash === '#split-testing') selectTab('split-testing');
  }
  function signOut() {
    splitView = null; splitId = ''; splitTab = 'active'; splitListKey = ''; splitReportId = ''; $('split-report').hidden = true; ++splitRevision;
    resetTransfer(); credential = ''; sessionStorage.removeItem('lirAdminCredential');
    try { localStorage.removeItem('lirAdminSession'); } catch (_) {}
    $('signin').hidden = false; $('workspace').hidden = true; $('signout').hidden = true;
  }
  $('signout').addEventListener('click', function () {
    admin('logout').then(function () {
      if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect();
      signOut(); $('signin-status').textContent = 'You are signed out of this browser.';
    }).catch(function (error) { status('Could not sign out yet. Please try again. ' + error.message); });
  });
  function signIn(response) {
    $('signin-status').textContent = 'Checking your sign-in…';
    credential = response.credential;
    admin('session').then(function (result) {
      sessionStorage.setItem('lirAdminCredential', credential); $('signin-status').textContent = ''; unlock(result);
    }).catch(function (error) { signOut(); $('signin-status').textContent = error.message; });
  }
  function loadLogin() {
    call('adminConfig').then(function (config) {
      if (!config || !config.clientId) throw new Error('Google sign-in has not been configured yet.');
      var attempts = 0;
      function initialize() {
        if (!window.google || !google.accounts || !google.accounts.id) {
          if (++attempts < 30) return setTimeout(initialize, 200);
          throw new Error('Google sign-in did not load.');
        }
        google.accounts.id.initialize({ client_id: config.clientId, callback: signIn, auto_select: true });
        google.accounts.id.renderButton($('google-button'), { theme: 'outline', size: 'large', text: 'signin_with' });
        if (credential) admin('session').then(unlock).catch(signOut);
      }
      initialize();
    }).catch(function (error) { $('signin-status').textContent = error.message; });
  }
  function selectTab(name) {
    resetTransfer();
    document.querySelectorAll('.tabs button').forEach(function (button) { button.setAttribute('aria-selected', button.dataset.tab === name); });
    document.querySelectorAll('.panel').forEach(function (panel) { panel.classList.toggle('active', panel.id === name); });
    history.replaceState(null, '', '#' + name);
    if (name === 'appointments') loadAppointments();
    if (name === 'analytics') loadAnalytics();
    if (name === 'split-testing') loadSplitTests();
  }
  function metric(label, value, note) {
    var card = document.createElement('div'); card.className = 'metric';
    var title = document.createElement('span'), number = document.createElement('strong'), small = document.createElement('small');
    title.textContent = label; number.textContent = value; small.textContent = note || '';
    card.append(title, number, small); return card;
  }
  function detail(label, value) {
    var node = document.createElement('div');
    var strong = document.createElement('strong'); strong.textContent = label + ': ';
    node.append(strong, document.createTextNode(value || 'Not provided')); return node;
  }
  function formatTime(iso) {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso));
  }
  function actionButton(label, fn, danger) {
    var button = document.createElement('button'); button.type = 'button'; button.textContent = label;
    if (danger) button.className = 'danger'; button.addEventListener('click', fn); return button;
  }
  function confirm(title, copy, cancel) {
    $('confirm-title').textContent = title; $('confirm-copy').textContent = copy;
    $('cancel-confirm').hidden = !cancel; $('confirm-text').value = '';
    $('confirm-action').disabled = !!cancel; pendingAction = null;
    $('confirm-dialog').returnValue = '';
    $('confirm-dialog').showModal();
    return new Promise(function (resolve) { pendingAction = { resolve: resolve, cancel: cancel }; });
  }
  $('confirm-dialog').addEventListener('close', function () {
    if (pendingAction) { pendingAction.resolve($('confirm-dialog').returnValue === 'confirm'); pendingAction = null; }
  });
  $('confirm-text').addEventListener('input', function () { $('confirm-action').disabled = $('confirm-text').value !== 'CANCEL'; });
  function resetTransfer() {
    if (!armedTransfer) return;
    clearTimeout(armedTransfer.timer);
    armedTransfer.button.textContent = armedTransfer.label;
    armedTransfer.button.classList.remove('confirm-transfer');
    armedTransfer.button.setAttribute('aria-pressed', 'false');
    armedTransfer = null;
  }
  function changeHost(appt, host, button) {
    if (button.disabled) return;
    if (!armedTransfer || armedTransfer.button !== button) {
      resetTransfer();
      armedTransfer = { button: button, label: button.textContent, timer: setTimeout(resetTransfer, 15000) };
      button.textContent = 'Click one more time to confirm: ' + host;
      button.classList.add('confirm-transfer');
      button.setAttribute('aria-pressed', 'true');
      return;
    }
    resetTransfer();
    button.disabled = true; button.textContent = 'Updating…'; status('Updating appointment…');
    admin('assignment', { id: appt.id, expectedHost: appt.host, host: host, confirm: true })
      .then(function () { status('Assignment updated.'); loadAppointments(); })
      .catch(function (error) { status(error.message); button.disabled = false; button.textContent = host === 'Both' ? 'Add both hosts' : 'Transfer to ' + host; });
  }
  function cancelAppointment(appt) {
    resetTransfer();
    confirm('Cancel appointment?', 'This will cancel ' + appt.client + '’s appointment on ' + formatTime(appt.start) + '.', false)
      .then(function (ok) { if (!ok) return; return confirm('Final cancellation', 'Type CANCEL to confirm. This removes the calendar event.', true)
        .then(function (sure) { if (!sure) return; status('Cancelling appointment…');
          return admin('cancel', { id: appt.id, confirm: true, confirmText: $('confirm-text').value })
            .then(function () { status('Appointment cancelled.'); loadAppointments(); }); }); })
      .catch(function (error) { status(error.message); });
  }
  var attendeeAppointment = null;
  function openAttendee(appt) {
    resetTransfer(); attendeeAppointment = appt; $('attendee-form').reset(); $('attendee-status').textContent = '';
    $('attendee-save').disabled = false; $('attendee-context').textContent = appt.client + ' · ' + formatTime(appt.start) + '. The existing host and pre-call email stay unchanged.';
    $('attendee-dialog').showModal(); $('attendee-name').focus();
  }
  $('attendee-close').addEventListener('click', function () { $('attendee-dialog').close(); });
  $('attendee-form').addEventListener('submit', function (event) {
    event.preventDefault(); if (!attendeeAppointment || $('attendee-save').disabled) return;
    $('attendee-save').disabled = true; $('attendee-status').textContent = 'Adding attendee…';
    admin('addAttendee', { id: attendeeAppointment.id, confirm: true, attendee: { name: $('attendee-name').value, email: $('attendee-email').value, phone: $('attendee-phone').value } })
      .then(function (result) { $('attendee-dialog').close(); status(result.alreadyPresent ? 'This attendee is already on the invitation.' : 'Attendee added. Calendar invitation sent.'); loadAppointments(); })
      .catch(function (error) { $('attendee-status').textContent = error.message; })
      .finally(function () { $('attendee-save').disabled = false; });
  });
  function loadAppointments() {
    return loadSnapshot('appointments', function () { return admin('appointments'); }, renderAppointments, 'appointments-updating');
  }
  function renderAppointments(result) {
      resetTransfer();
      var list = $('appointment-list');
      $('rotation').replaceChildren(metric('Benjamin this month', result.counts.Benjamin, result.month),
        metric('Ricardo this month', result.counts.Ricardo, result.month), metric('Next in rotation', result.nextUp, 'When both are available'));
      list.replaceChildren();
      if (!result.appointments.length) { list.textContent = 'No upcoming exploration calls found.'; return; }
      result.appointments.filter(function (appt) { return Date.parse(appt.start) > Date.now(); }).forEach(function (appt) {
        var card = document.createElement('article'); card.className = 'appointment';
        var name = document.createElement('h3'); name.textContent = appt.client || appt.title;
        var time = document.createElement('p'); time.className = 'meta'; time.textContent = formatTime(appt.start);
        var details = document.createElement('div'); details.className = 'detail';
        details.append(detail('Assigned to', appt.host), detail('Meeting', appt.type),
          detail('Pre-call email', appt.emailStatus), detail('Client goal', appt.purpose),
          detail('Email', appt.email), detail('Phone', appt.phone),
          detail('Notes', appt.notes), detail('Attendees', appt.guests.join(', ')));
        if (appt.type === 'Google video call') {
          var meeting = document.createElement('div');
          if (appt.videoUrl && /^https:\/\//i.test(appt.videoUrl)) {
            var meetingLink = document.createElement('a'); meetingLink.href = appt.videoUrl;
            meetingLink.textContent = 'Join video call'; meetingLink.target = '_blank'; meetingLink.rel = 'noopener';
            meeting.appendChild(meetingLink);
          } else meeting.textContent = 'Video link: Not available yet';
          details.appendChild(meeting);
        }
        if (appt.calendarUrl && /^https:\/\//i.test(appt.calendarUrl)) {
          var calendarLink = document.createElement('a'); calendarLink.href = appt.calendarUrl;
          calendarLink.textContent = 'Open calendar event'; calendarLink.target = '_blank'; calendarLink.rel = 'noopener';
          details.appendChild(calendarLink);
        }
        (appt.additionalAttendees || []).forEach(function (contact) { details.appendChild(detail('Additional attendee', contact.name + ' · ' + contact.email + (contact.phone ? ' · ' + contact.phone : ''))); });
        var actions = document.createElement('div'); actions.className = 'actions';
        actions.appendChild(actionButton('Add attendee', function () { openAttendee(appt); }));
        ['Benjamin', 'Ricardo', 'Both'].filter(function (host) { return host !== appt.host; }).forEach(function (host) {
          actions.appendChild(actionButton(host === 'Both' ? 'Add both hosts' : 'Transfer to ' + host,
            function (event) { changeHost(appt, host, event.currentTarget); }));
        });
        actions.appendChild(actionButton('Cancel appointment', function () { cancelAppointment(appt); }, true));
        card.append(name, time, details, actions); list.appendChild(card);
      });
  }
  function loadAnalytics() {
    var range = $('analytics-range').value;
    return loadSnapshot('analytics-' + range, function () { return admin('analytics', { range: range }); }, function (result) {
      if ($('analytics-range').value === range) renderAnalytics(result);
    }, 'analytics-updating');
  }
  function renderAnalytics(result) {
      $('tracking-status').className = result.stale ? 'warning' : '';
      $('tracking-status').textContent = result.stale ? 'Tracking may be stale. Last real page view: ' + (result.latestReal || 'none found') :
        'Website events · ' + result.start + ' to ' + result.end;
      $('analytics-metrics').replaceChildren(metric('Tracked visits', result.visits, 'Unique sessions'),
        metric('Total leads', result.leads == null ? 'Not available' : result.leads, 'Unique contacts · forms, guide downloads & bookings'),
        metric('Average time on site', result.averageTimeSeconds == null ? 'Collecting timing' : duration(result.averageTimeSeconds), result.averageTimeSeconds == null ? 'Reliable timing starts with new public visits' : 'Visible-tab time · ' + (result.measuredTimeVisits || 0) + ' measured visits'),
        metric('Average pages per visit', result.averagePages == null ? 'Not available' : result.averagePages.toFixed(1), 'Page views per session'),
        metric('Chat conversations', result.chatConversations == null ? 'Not available' : result.chatConversations, 'Conversations with a visitor reply'),
        metric('Chat → booked call', result.chatConversion == null ? 'No conversations yet' : result.chatConversion.toFixed(1) + '%', (result.chatBooked || 0) + ' confirmed bookings'),
        metric('Tracked form enquiries', result.enquiries, 'Sessions with a submission event'),
        metric('Booking-page visitors', result.bookingVisitors, 'Unique visits to the consult page'));
      $('metric-notes').textContent = [result.leadNote, result.timingNote, result.chatNote].filter(Boolean).join(' ');
      var chart = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      chart.setAttribute('class', 'line-chart'); chart.setAttribute('viewBox', '0 0 800 180');
      chart.setAttribute('role', 'img'); chart.setAttribute('aria-label', 'Tracked visits by day');
      var max = Math.max(1, ...result.series.map(function (point) { return point.visits; }));
      var points = result.series.map(function (point, index) {
        var x = result.series.length === 1 ? 400 : index / (result.series.length - 1) * 780 + 10;
        return x.toFixed(1) + ',' + (165 - point.visits / max * 145).toFixed(1);
      }).join(' ');
      if (points) {
        var line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        line.setAttribute('points', points); line.setAttribute('fill', 'none');
        line.setAttribute('stroke', '#2b715b'); line.setAttribute('stroke-width', '4');
        line.setAttribute('stroke-linejoin', 'round'); chart.appendChild(line);
        if (result.series.length === 1) {
          var dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
          var coordinate = points.split(','); dot.setAttribute('cx', coordinate[0]); dot.setAttribute('cy', coordinate[1]);
          dot.setAttribute('r', '5'); dot.setAttribute('fill', '#2b715b'); chart.appendChild(dot);
        }
      }
      $('visits-chart').replaceChildren(chart);
      var caption = document.createElement('p'); caption.className = 'chart-caption';
      caption.textContent = result.series.length ? result.series[0].date + ' to ' + result.series[result.series.length - 1].date : 'No tracked visits in this range.';
      $('visits-chart').appendChild(caption);
      $('top-pages').replaceChildren();
      var top = Math.max(1, ...result.topPages.map(function (page) { return page.views; }));
      result.topPages.forEach(function (page) {
        var row = document.createElement('div'); row.className = 'page-row';
        var path = document.createElement('span'); path.textContent = pageName(page.path); path.title = page.path;
        var track = document.createElement('div'); track.className = 'page-track';
        var fill = document.createElement('div'); fill.className = 'page-fill'; fill.style.width = page.views / top * 100 + '%'; track.appendChild(fill);
        var count = document.createElement('strong'); count.textContent = page.views; row.append(path, track, count); $('top-pages').appendChild(row);
      });
  }


  var splitView = null, splitId = '', splitTab = 'active', splitPending = false, splitRevision = 0;
  var splitRequest = null, splitListKey = '', splitReportId = '', splitClockOffset = 0;
  function splitFormat(option) {
    return typeof option === 'number' ? option + 's' : option === 'guide' ? 'Relocation Guide' : 'Suburb Quiz';
  }
  function splitPct(n,d) { return d ? (100*n/d).toFixed(1) + '%' : '—'; }
  function splitStatus(msg) { $('split-status').textContent = msg; $('split-status').hidden = !msg; }
  function splitCurrent() { return !!viewerEmail && !$('workspace').hidden && location.hash === '#split-testing'; }
  function splitButton(text, fn) {
    var b = document.createElement('button'); b.type = 'button'; b.textContent = text; b.addEventListener('click',fn); return b;
  }
  function splitNow() { return Date.now() + splitClockOffset; }
  function splitLeft(ms) {
    var n = Math.max(0,Math.ceil(ms/60000));
    return Math.floor(n/1440) + 'd ' + Math.floor(n/60)%24 + 'h ' + n%60 + 'm';
  }

  function splitPlanPreview(arms,b,d) {
    if (!Number.isFinite(b) || !Number.isFinite(d) || b<.5 || d<.5 || b+d>=100) return null;
    var p=b/100,q=(b+d)/100,m=(p+q)/2,z=arms===3?2.713:2.327;
    var n=Math.max(40,Math.ceil(Math.pow(z*Math.sqrt(2*m*(1-m))+.842*Math.sqrt(p*(1-p)+q*(1-q)),2)/Math.pow(q-p,2)));
    return {targetPerArm:n,maxDays:90,estimateMonthly:128,baselinePct:b,liftPct:d};
  }
  function splitDays(arms,plan) { return Math.ceil(arms*plan.targetPerArm*30/plan.estimateMonthly); }
  function splitFormEstimate() {
    var kind=$('split-kind').value, arms=kind==='delay' && $('split-c').value ? 3 : 2;
    var plan=splitPlanPreview(arms,Number($('split-baseline').value),Number($('split-lift').value));
    if (!plan) { $('split-plan').textContent='Enter a valid baseline and improvement.'; return; }
    var days=splitDays(arms,plan);
    $('split-plan').textContent='Target: '+plan.targetPerArm.toLocaleString()+' visits per option. Estimated: at least '+days+' days at recent traffic.'+
      (days>plan.maxDays?' Likely beyond the 90-day limit.':' Up to 90 days; can finish early with strong evidence.');
  }
  function splitForecast(t,report) {
    var plan=t.plan, elapsed=Math.max(0,(splitNow()-t.startsAt)/86400000);
    var total=report ? report.rows.reduce(function(n,r){return n+r.sessions;},0):0;
    var observed=report && elapsed>=7 && total>=10, n;
    if (!observed) n=splitDays(t.options.length,plan);
    else {
      var min=report.rows.reduce(function(a,r){return Math.min(a,r.sessions);},Infinity);
      var rate=total/elapsed/t.options.length;
      n=Math.ceil(elapsed+Math.max(0,plan.targetPerArm-min)/rate);
    }
    var approx=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',year:'numeric'}).format(new Date(t.startsAt+n*86400000));
    return 'Estimated sample target: '+(observed?'around ':'no earlier than ')+approx+
      (n>plan.maxDays?' · beyond the 90-day limit':'');
  }
  function splitPlanCard(t,report) {
    var box=$('split-list').querySelector('[data-split-plan="'+t.id+'"]');
    if(box && t.plan) box.textContent=t.finalizing?'Finalizing results…':splitForecast(t,report);
  }
  function splitTick() {
    if (!splitCurrent()) return;
    $('split-list').querySelectorAll('[data-split-until]').forEach(function(node) {
      var label = node.dataset.splitLabel + ' ' + splitLeft(Number(node.dataset.splitUntil) - splitNow());
      if (node.textContent !== label) node.textContent = label;
    });
    // Refresh promptly when the countdown crosses either threshold.
    if (!splitRequest && !splitPending && splitView && splitView.tests.some(function(t){
      return t.active && ((!t.finalizing && t.endsAt <= splitNow()) || (t.resultsAt > splitView.now && t.resultsAt <= splitNow()));
    })) loadSplitTests(null,true);
  }
  function splitSetKind(kind) {
    $('split-delays').hidden = kind !== 'delay';
    $('split-name').value = kind === 'offer' ? 'Homepage offer: Guide vs. Quiz' : 'Homepage popup timing';
    $('split-baseline-label').textContent = kind === 'offer' ? 'Expected click rate (%)' : 'Expected saved-lead rate (%)';
    $('split-baseline').value = kind === 'offer' ? '10' : '3';
    $('split-lift').value = kind === 'offer' ? '10' : '3';
    splitFormEstimate();
  }
  function splitForm(open) {
    $('split-start').hidden = !open;
    $('split-add').setAttribute('aria-expanded',String(open));
    if (open) { splitSetKind($('split-kind').value); $('split-kind').focus(); }
  }
  function splitViewTab(tab) {
    splitTab = tab; splitId = ''; splitReportId = ''; splitListKey = '';
    $('split-report').hidden = true; ++splitRevision;
    if (splitView) paintSplitTests(splitView);
    loadSplitTests(null,true);
  }
  function paintSplitTests(view) {
    var active = view.tests.filter(function(t){return t.active;});
    var done = view.tests.filter(function(t){return !t.active;});
    if (splitTab === 'completed' && !done.length) splitTab = 'active';
    $('split-completed').hidden = !done.length;
    $('split-active').setAttribute('aria-pressed',String(splitTab === 'active'));
    $('split-completed').setAttribute('aria-pressed',String(splitTab === 'completed'));
    var blocked = active.map(function(t){return t.kind;});
    var available = ['offer','delay'].filter(function(k){return !blocked.includes(k);});
    var select = $('split-kind');
    Array.from(select.options).forEach(function(opt){opt.disabled = blocked.includes(opt.value);});
    if (!available.includes(select.value) && available.length) { select.value = available[0]; splitSetKind(select.value); }
    $('split-add').hidden = !view.canEdit;
    $('split-add').disabled = !available.length || splitPending;
    if (!available.length || !view.canEdit) splitForm(false);
    var visibleTests = splitTab === 'active' ? active : done;
    var resultTests = visibleTests.filter(function(t){return t.resultsAt <= splitNow();});
    var selected = resultTests.find(function(t){return t.id === splitId;}) || resultTests[0];
    var nextId = selected ? selected.id : '';
    if (nextId !== splitId || !nextId) { splitId = nextId; if (splitReportId !== nextId) $('split-report').hidden = true; }
    var signature = JSON.stringify([splitTab,splitId,visibleTests.map(function(t){return [t.id,t.active,t.finalizing,t.resultsAt<=splitNow()];})]);
    if (signature === splitListKey) { splitTick(); return selected; }
    splitListKey = signature;
    var list = $('split-list'), nodes = [];
    visibleTests.forEach(function(t) {
      var card = document.createElement('article'); card.className = 'split-test-card';
      var heading = document.createElement('h3'); heading.textContent = t.name;
      var start = document.createElement('div'); start.textContent = 'Started ' + formatTime(t.startsAt);
      var sub = document.createElement('div'); sub.className = 'split-test-meta';
      if (t.active && t.plan) {
        sub.textContent = 'Target: ' + t.plan.targetPerArm.toLocaleString() + ' visits per option';
        var planLine = document.createElement('div'); planLine.className = 'split-test-meta';
        planLine.dataset.splitPlan = t.id;
        planLine.textContent = t.finalizing ? 'Finalizing results…' : splitForecast(t,null);
        card.append(heading,start,sub,planLine);
      } else if (t.active) {
        var left = document.createElement('strong'); left.dataset.splitUntil = t.endsAt; left.dataset.splitLabel = 'Time left:';
        sub.append(left);
      } else sub.textContent = 'Ended ' + formatTime(t.endsAt);
      if (!t.active || !t.plan) card.append(heading,start,sub);
      if (t.resultsAt > splitNow()) {
        var locked = document.createElement('div'); locked.className = 'split-test-meta';
        locked.dataset.splitUntil = t.resultsAt; locked.dataset.splitLabel = 'Results in';
        card.append(locked);
      } else {
        var button = splitButton('Results',function() {
          if (splitId === t.id) return;
          splitId = t.id; splitReportId = ''; splitListKey = ''; $('split-report').hidden = true;
          ++splitRevision; if (splitView) paintSplitTests(splitView); loadSplitTests();
        });
        button.setAttribute('aria-pressed',String(t.id === splitId));
        card.append(button);
      }
      nodes.push(card);
    });
    if (!nodes.length) { var empty = document.createElement('p'); empty.textContent = 'No active tests.'; nodes.push(empty); }
    list.replaceChildren.apply(list,nodes); splitTick();
    return selected;
  }
  async function loadSplitTests(id, quiet) {
    if (id) splitId = id;
    if (!splitCurrent()) return;
    if (splitRequest) { if (!quiet) splitRequest.finally(function(){ if(splitCurrent()) loadSplitTests(id,quiet); }); return splitRequest; }
    var revision = ++splitRevision, owner = viewerEmail;
    if (!splitView) splitStatus('Loading…');
    splitRequest = (async function() {
      try {
        var view = await admin('splitOverview');
        if (!splitCurrent() || owner !== viewerEmail || revision !== splitRevision) return;
        splitClockOffset = Number(view.now) - Date.now();
        splitView = view;
        var test = paintSplitTests(view);
        if (test) {
          var report = await admin('splitReport',{id:test.id});
          if (!splitCurrent() || owner !== viewerEmail || revision !== splitRevision || test.id !== splitId) return;
          if (!report.locked) { renderSplitReport(test,report); splitPlanCard(test,report); splitReportId = test.id; }
        }
        splitStatus('');
      } catch (error) {
        if (splitCurrent() && owner === viewerEmail && revision === splitRevision && !quiet)
          splitStatus('Could not refresh split tests: ' + error.message);
      }
    })();
    try { await splitRequest; } finally { splitRequest = null; }
  }
  function renderSplitReport(test, report) {
    $('split-report-title').textContent = test.name + ': results';
    var recommendation = $('split-recommendation');
    recommendation.hidden = report.active;
    recommendation.textContent = report.suggested == null ? (test.plan ? 'No clear winner by the 90-day limit' : 'No clear winner') : 'Suggested winner: ' + splitFormat(report.suggested);
    if (test.selected) recommendation.textContent += ' · Using ' + splitFormat(test.selected.option);
    var offer = test.kind === 'offer';
    var canApply = !report.active && splitView.canEdit && splitView.latestByKind && splitView.latestByKind[test.kind] === test.id;
    $('split-primary').textContent = offer ? 'Clicks (CTR)' : 'Popup views';
    $('split-apply-col').hidden = !canApply;
    var rows = report.rows.map(function(r) {
      var row = document.createElement('tr');
      [splitFormat(r.option),r.sessions,offer ? r.clicks+' ('+splitPct(r.clicks,r.sessions)+')' : r.popupViews,
        r.leads,splitPct(r.converted,r.sessions),duration(r.avgSeconds)].forEach(function(value,i) {
        var cell = document.createElement(i===0?'th':'td'); if (i===0) cell.scope='row';
        cell.textContent=value; row.append(cell);
      });
      if (canApply) {
        var cell = document.createElement('td');
        cell.append(splitButton('Use option',async function() {
          if (await confirm('Use this option?',splitFormat(r.option)+' will become the homepage default for this setting.',false))
            saveSplitTest('splitApply',{id:test.id,option:r.option},test.id);
        }));
        row.append(cell);
      }
      return row;
    });
    $('split-rows').replaceChildren.apply($('split-rows'),rows);
    $('split-report').hidden = false;
  }
  async function saveSplitTest(action, data, id) {
    if (splitPending || !splitView || !splitView.canEdit) return;
    splitPending = true; ++splitRevision;
    splitStatus('Saving…');
    var save = $('split-start').querySelector('button[type="submit"]'); save.disabled = true;
    try {
      var result = await admin(action,data);
      if (!splitCurrent()) return;
      if (action === 'splitStart') { splitForm(false); splitTab = 'active'; splitListKey = ''; }
      if (splitRequest) await splitRequest;
      await loadSplitTests(id || result.id);
    } catch (error) { if (splitCurrent()) splitStatus(error.message); }
    finally { splitPending = false; save.disabled = false; if (splitCurrent() && splitView) paintSplitTests(splitView); }
  }
  $('split-refresh').addEventListener('click',function(){if (!splitPending) loadSplitTests();});
  $('split-active').addEventListener('click',function(){if (splitTab !== 'active') splitViewTab('active');});
  $('split-completed').addEventListener('click',function(){if (splitTab !== 'completed') splitViewTab('completed');});
  $('split-add').addEventListener('click',function(){splitForm($('split-start').hidden);});
  $('split-cancel').addEventListener('click',function(){splitForm(false);$('split-add').focus();});
  $('split-kind').addEventListener('change',function(){splitSetKind(this.value);});
  ['split-baseline','split-lift','split-c'].forEach(function(id){$(id).addEventListener('input',splitFormEstimate);});
  $('split-start').addEventListener('submit',async function(e) {
    e.preventDefault();
    if (splitPending) return;
    var kind = $('split-kind').value;
    var options = kind === 'offer' ? ['guide','quiz'] : ['split-a','split-b','split-c'].map(function(id){return $(id).value;}).filter(Boolean).map(Number);
    if (new Set(options).size !== options.length || options.length < 2) { splitStatus('Enter at least two distinct options.'); return; }
    var baselinePct = Number($('split-baseline').value), liftPct = Number($('split-lift').value);
    if (!splitPlanPreview(options.length,baselinePct,liftPct)) { splitStatus('Enter a valid baseline and improvement.'); return; }
    if (await confirm('Start split test?', 'The test can finish early with strong evidence, or end without a winner at 90 days.',false))
      saveSplitTest('splitStart',{kind:kind,options:options,baselinePct:baselinePct,liftPct:liftPct,name:$('split-name').value});
  });
  setInterval(splitTick,15000);
  document.querySelectorAll('.tabs button').forEach(function (button) { button.addEventListener('click', function () { selectTab(button.dataset.tab); }); });
  $('analytics-range').addEventListener('change', loadAnalytics);
  function refreshActiveView() {
    if (document.visibilityState !== 'visible' || $('workspace').hidden) return;
    if (location.hash === '#appointments') loadAppointments();
    if (location.hash === '#analytics') loadAnalytics();
    if (location.hash === '#split-testing' && !splitPending) loadSplitTests(null, true);
  }
  setInterval(refreshActiveView, 60000);
  document.addEventListener('visibilitychange', refreshActiveView);
  loadLogin();
}());

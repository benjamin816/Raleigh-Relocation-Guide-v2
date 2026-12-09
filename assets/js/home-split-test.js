(function () {
  'use strict';
  var keys = { current:'livrSplitAssignmentsV2', legacy:'livrSplitAssignmentV1', session:'livrAnalyticsSessionId' };
  var offers = {
    guide: { href:'/2026/', label:'Get the Raleigh Relocation Guide' },
    quiz: { href:'/quiz/', label:'Find My Raleigh Suburb' }
  };
  function allowed() {
    return location.protocol === 'https:' && /^(www\.)?raleighncguide\.com$/i.test(location.hostname) &&
      !/[?&]analytics_diagnostic=/i.test(location.search);
  }
  function validOption(kind, v) {
    return kind === 'delay' ? Number.isInteger(v) && v >= 10 && v <= 180 :
      kind === 'offer' && Object.prototype.hasOwnProperty.call(offers, v);
  }
  function read() {
    try {
      var rows = JSON.parse(sessionStorage.getItem(keys.current) || 'null');
      if (!Array.isArray(rows)) rows = [JSON.parse(sessionStorage.getItem(keys.legacy) || 'null')];
      return rows.filter(function(a) {
        return a && /^pop_[a-f0-9]{32}$/.test(a.id) && /^sess_[a-z0-9]+_[a-z0-9]+$/.test(a.session) &&
          a.session === sessionStorage.getItem(keys.session) && validOption(a.kind,a.option) && Date.now() < a.validUntil;
      });
    } catch (_) { return []; }
  }
  function put(rows) {
    try {
      sessionStorage.setItem(keys.current, JSON.stringify(rows));
      return true;
    } catch (_) { return false; }
  }
  function mark(url) {
    var rows = allowed() ? read() : [];
    if (!rows.length) return url;
    try {
      var target = new URL(url, location.origin);
      if (target.origin !== location.origin) return url;
      target.hash = (target.hash ? target.hash.slice(1) + '&' : '') + 'livr-split=' +
        rows.map(function(a){return a.id + '.' + a.session;}).join(',');
      return target.href;
    } catch (_) { return url; }
  }
  function render(option, assignment, tracker) {
    var block = document.getElementById('home-split-offer'), link = document.getElementById('home-split-offer-cta');
    if (!block || !link || !validOption('offer',option)) return;
    link.href = offers[option].href;
    link.textContent = offers[option].label;
    block.hidden = false;
    if (assignment) {
      var click = function(e) {
        if (e.type === 'auxclick' && e.button !== 1) return;
        tracker.track('split_cta_click',{popup_variant: assignment.id + ':' + assignment.option});
        tracker.flush(true);
      };
      link.addEventListener('click',click);
      link.addEventListener('auxclick',click);
    }
  }
  function setup(tracker) {
    var rows = allowed() ? read() : [];
    var savedOffer = rows.find(function(a){return a.kind === 'offer';});
    var savedDelay = rows.find(function(a){return a.kind === 'delay';});
    var fallback = { delay:savedDelay ? savedDelay.option : 10, changed:!!savedDelay && savedDelay.option !== 10 };
    if (!tracker || !allowed() || !window.RALEIGH_BOOKING_RELAY_URL || !document.body.classList.contains('page-home'))
      return Promise.resolve(fallback);
    if (savedOffer) render(savedOffer.option,savedOffer,tracker);
    var controller = new AbortController();
    var timer = setTimeout(function() { controller.abort(); },4200);
    return fetch(window.RALEIGH_BOOKING_RELAY_URL,{method:'POST',headers:{'Content-Type':'application/json'},
      credentials:'omit',cache:'no-store',body:JSON.stringify({method:'adminConfig',args:[]}),signal:controller.signal})
      .then(function(r){if(!r.ok) throw new Error('Config unavailable'); return r.json();})
      .then(function(body){
        var cfg = body.ok && body.result && body.result.popupExperiment;
        if (!cfg) return fallback;
        var delay = validOption('delay',cfg.defaultDelay) ? cfg.defaultDelay : 10;
        var eligible = tracker.isNewSession && tracker.isNewSession();
        try { eligible = eligible && localStorage.getItem('livrLeadPopupSubmitted') !== 'true' &&
          !localStorage.getItem('livrBookingReportedAt'); } catch (_) { eligible = false; }
        var tests = Array.isArray(cfg.activeTests) ? cfg.activeTests : [cfg.active];
        if (eligible) tests.forEach(function(t) {
          if (!t || !/^pop_[a-f0-9]{32}$/.test(t.id) || rows.some(function(a){return a.kind === t.kind;}) ||
              !Array.isArray(t.options) || t.options.length < 2 || t.options.length > 3 ||
              !t.options.every(function(v){return validOption(t.kind,v);})) return;
          var session = tracker.getSessionId(), option = t.options[Math.floor(Math.random()*t.options.length)];
          var validUntil = Date.now() + Math.max(0,t.endsAt-cfg.now);
          if (!/^sess_[a-z0-9]+_[a-z0-9]+$/.test(session) || !(validUntil > Date.now())) return;
          var next = rows.concat([{id:t.id,kind:t.kind,option:option,session:session,validUntil:validUntil}]);
          if (put(next)) { rows = next; tracker.track('split_assignment',{popup_variant:t.id+':'+option}); }
        });
        var assignedDelay = rows.find(function(a){return a.kind === 'delay';});
        var assignedOffer = rows.find(function(a){return a.kind === 'offer';});
        if (assignedDelay) delay = assignedDelay.option;
        if (!savedOffer) render(assignedOffer ? assignedOffer.option : cfg.defaultOffer,assignedOffer,tracker);
        return { delay:delay, changed:delay!==10 };
      }).catch(function(){return fallback;}).finally(function(){clearTimeout(timer);});
  }
  window.LivrPopupSplit = { setup:setup, sourcePage:mark };
}());

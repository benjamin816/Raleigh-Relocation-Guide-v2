(function () {
  'use strict';
  var key = 'livrSplitAssignmentV1', sessionKey = 'livrAnalyticsSessionId';
  var offers = {
    guide: { href: '/2026/', label: 'Get the Raleigh Relocation Guide' },
    quiz: { href: '/quiz/', label: 'Find My Raleigh Suburb' }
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
      var a = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (a && /^pop_[a-f0-9]{32}$/.test(a.id) && /^sess_[a-z0-9]+_[a-z0-9]+$/.test(a.session) &&
          a.session === sessionStorage.getItem(sessionKey) && validOption(a.kind,a.option) && Date.now() < a.validUntil) return a;
    } catch (_) {}
    return null;
  }
  function put(value) {
    try { sessionStorage.setItem(key, JSON.stringify(value)); return true; } catch (_) { return false; }
  }
  function mark(url) {
    var a = allowed() && read();
    if (!a) return url;
    try {
      var target = new URL(url, location.origin);
      if (target.origin !== location.origin) return url;
      target.hash = (target.hash ? target.hash.slice(1) + '&' : '') + 'livr-split=' + a.id + '.' + a.session;
      return target.href;
    } catch (_) { return url; }
  }
  function render(option, assignment, tracker) {
    var block = document.getElementById('home-split-offer'), link = document.getElementById('home-split-offer-cta');
    if (!block || !link || !validOption('offer',option)) return;
    link.href = offers[option].href;
    link.textContent = offers[option].label;
    block.hidden = false;
    if (assignment && assignment.kind === 'offer') {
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
    var fallback = { delay: 10, changed: false };
    var saved = allowed() && read();
    if (saved && saved.kind === 'offer') render(saved.option,saved,tracker);
    if (!tracker || !allowed() || !window.RALEIGH_BOOKING_RELAY_URL || !document.getElementById('home-split-offer'))
      return Promise.resolve(fallback);
    var controller = new AbortController();
    var timer = setTimeout(function() { controller.abort(); }, 4200);
    return fetch(window.RALEIGH_BOOKING_RELAY_URL,{method:'POST',headers:{'Content-Type':'application/json'},
      credentials:'omit',cache:'no-store',body:JSON.stringify({method:'adminConfig',args:[]}),signal:controller.signal})
      .then(function(r){ if (!r.ok) throw new Error('Config unavailable'); return r.json(); })
      .then(function(body){
        var cfg = body.ok && body.result && body.result.popupExperiment;
        if (!cfg) return fallback;
        var delay = validOption('delay',cfg.defaultDelay) ? cfg.defaultDelay : 10;
        var a = saved;
        var t = cfg.active;
        var eligible = tracker.isNewSession && tracker.isNewSession();
        try {
          eligible = eligible && localStorage.getItem('livrLeadPopupSubmitted') !== 'true' &&
            !localStorage.getItem('livrBookingReportedAt') && t && /^pop_[a-f0-9]{32}$/.test(t.id) &&
            Array.isArray(t.options) && t.options.length >= 2 && t.options.length <= 3 &&
            t.options.every(function(value){return validOption(t.kind,value);});
        } catch (_) { eligible = false; }
        if (!a && eligible) {
          var session = tracker.getSessionId();
          var option = t.options[Math.floor(Math.random()*t.options.length)];
          var validUntil = Date.now() + Math.max(0, t.endsAt - cfg.now);
          if (/^sess_[a-z0-9]+_[a-z0-9]+$/.test(session) && validUntil > Date.now()) {
            var candidate = {id:t.id,kind:t.kind,option:option,session:session,validUntil:validUntil};
            if (put(candidate)) { a = candidate; tracker.track('split_assignment',{popup_variant:t.id+':'+option}); }
          }
        }
        if (a && a.kind === 'delay') delay = a.option;
        if (!saved || saved.kind !== 'offer') render(a && a.kind === 'offer' ? a.option : cfg.defaultOffer,a,tracker);
        return { delay: delay, changed: delay !== 10 };
      }).catch(function(){return saved && saved.kind === 'delay' ? {delay:saved.option,changed:saved.option!==10} : fallback;})
      .finally(function(){clearTimeout(timer);});
  }
  window.LivrPopupSplit = { setup: setup, sourcePage: mark };
}());

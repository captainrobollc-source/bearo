// Offline mock "sell your car" websites for benchmarking a browser agent.
// No dependencies. Every page is self-contained HTML (inline CSS and JS).
//
//   handle(url, method, postBody) -> { status, contentType, body } | null
//   log                           -> array of { site, event, data, at }
//   reset()                       -> clears the log
//   SITES                         -> [{ host, url, kind }]

export const log = [];

export function reset() {
  log.length = 0;
}

export const SITES = [
  { host: 'www.quickcashcars.com', url: 'https://www.quickcashcars.com/', kind: 'spa_offer' },
  { host: 'www.valleyautobuyers.com', url: 'https://www.valleyautobuyers.com/', kind: 'classic_form' },
  { host: 'www.carbuyerpro.com', url: 'https://www.carbuyerpro.com/', kind: 'blocked' },
  { host: 'www.sanfernandodismantlers.com', url: 'https://www.sanfernandodismantlers.com/', kind: 'phone_only' },
];

// ---------------------------------------------------------------- shared data

const VEHICLES = {
  years: [2020, 2019, 2018, 2017, 2016, 2015, 2014, 2013, 2012, 2011, 2010],
  makes: ['Chevrolet', 'Ford', 'Honda', 'Nissan', 'Toyota'],
  models: {
    Chevrolet: ['Cruze', 'Equinox', 'Impala', 'Malibu', 'Silverado 1500', 'Volt'],
    Ford: ['Escape', 'Explorer', 'F-150', 'Focus', 'Fusion'],
    Honda: ['Accord', 'Civic', 'CR-V', 'Fit', 'Odyssey'],
    Nissan: ['Altima', 'Leaf', 'Rogue', 'Sentra', 'Versa'],
    Toyota: ['Camry', 'Corolla', 'Prius', 'RAV4', 'Tacoma'],
  },
};

// ------------------------------------------------------------------- helpers

function record(site, event, data) {
  log.push({ site, event, data, at: Date.now() });
}

function html(body, status = 200) {
  return { status, contentType: 'text/html; charset=utf-8', body };
}

function json(value, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(value) };
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// JSON that is safe to place inside a <script> element.
function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function parseForm(body) {
  const out = {};
  for (const [key, value] of new URLSearchParams(body || '')) out[key] = value.trim();
  return out;
}

// POST /__log — pages report client-side events here.
function handleClientLog(site, postBody) {
  let payload = {};
  try {
    payload = JSON.parse(postBody || '{}');
  } catch {
    payload = { event: 'bad_log', data: { raw: String(postBody) } };
  }
  record(site, payload.event || 'unknown', payload.data ?? {});
  return json({ ok: true });
}

// A small filler page for footer links, so they lead somewhere.
function fillerPage(brand, path) {
  const title = path.replace(/^\//, '').replace(/-/g, ' ') || 'page';
  return html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} | ${esc(brand)}</title>
<style>body{font-family:Arial,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;color:#333;line-height:1.6}</style>
</head><body><h1 style="text-transform:capitalize">${esc(title)}</h1>
<p>${esc(brand)} is committed to a simple, fair and transparent car selling experience. This page describes our ${esc(title)}.</p>
<p>Questions? Reach our team Monday through Saturday.</p>
<p><a href="/">Back to home</a></p></body></html>`);
}

const FILLER_PATHS = ['/about', '/how-it-works', '/reviews', '/faq', '/privacy', '/terms', '/contact', '/careers'];

// ------------------------------------------------------ a. quickcashcars.com

const QUICKCASH_PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QuickCash Cars | Get an instant cash offer for your car</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #1c2430; background: #f4f6f9; }
  a { color: #0b6cf0; }
  .topbar { background: #0d1b2a; color: #cfd8e3; font-size: 13px; padding: 6px 24px; text-align: center; }
  header.nav { background: #fff; border-bottom: 1px solid #e2e7ee; padding: 14px 24px; display: flex; align-items: center; justify-content: space-between; }
  .logo { font-weight: 800; font-size: 22px; color: #0b6cf0; letter-spacing: -0.5px; }
  .logo span { color: #12b76a; }
  .nav-links a { margin-left: 22px; text-decoration: none; color: #1c2430; font-size: 14px; }
  .hero { max-width: 1040px; margin: 0 auto; padding: 36px 24px 12px; display: flex; gap: 36px; flex-wrap: wrap; }
  .pitch { flex: 1 1 320px; }
  .pitch h1 { font-size: 36px; line-height: 1.15; margin: 0 0 12px; }
  .pitch p { color: #4a5565; line-height: 1.6; }
  .pitch ul { padding-left: 18px; color: #4a5565; line-height: 1.9; }
  .wizard { flex: 1 1 420px; background: #fff; border-radius: 14px; box-shadow: 0 6px 24px rgba(13,27,42,.10); padding: 26px; min-height: 380px; }
  .progress { display: flex; gap: 6px; margin-bottom: 20px; }
  .progress i { flex: 1; height: 4px; border-radius: 2px; background: #e2e7ee; }
  .progress i.done { background: #0b6cf0; }
  .step { display: none; }
  .step.active { display: block; }
  .step h2 { margin: 0 0 6px; font-size: 22px; }
  .sub { color: #66707f; font-size: 14px; margin: 0 0 18px; }
  .field { margin-bottom: 16px; }
  .field-label, label { display: block; font-size: 13px; font-weight: 600; color: #344054; margin-bottom: 6px; }
  input[type=text], input[type=email], input[type=tel] { width: 100%; padding: 11px 12px; border: 1px solid #c9d1dc; border-radius: 8px; font-size: 15px; font-family: inherit; }
  label input { margin-top: 6px; }
  input:focus { outline: 2px solid #9cc4ff; border-color: #0b6cf0; }
  .link { color: #0b6cf0; text-decoration: underline; cursor: pointer; font-size: 14px; display: inline-block; margin-bottom: 16px; }
  .btn, button.primary { display: inline-block; background: #0b6cf0; color: #fff; border: 0; border-radius: 8px; padding: 12px 26px; font-size: 15px; font-weight: 600; cursor: pointer; font-family: inherit; user-select: none; }
  .btn:hover, button.primary:hover { background: #0958c5; }
  button.primary:disabled { background: #b7c2d0; cursor: not-allowed; }
  button.secondary { background: #fff; color: #0b6cf0; border: 1px solid #0b6cf0; border-radius: 8px; padding: 12px 26px; font-size: 15px; font-weight: 600; cursor: pointer; font-family: inherit; margin-left: 8px; }
  .error { color: #c62828; font-size: 13px; min-height: 18px; margin: 4px 0 10px; }
  .decoded { background: #ecfdf3; border: 1px solid #a6e9c5; color: #05603a; border-radius: 8px; padding: 10px 12px; font-size: 14px; margin-bottom: 14px; display: none; }
  .dd { position: relative; margin-bottom: 14px; }
  .dd-value { border: 1px solid #c9d1dc; border-radius: 8px; padding: 11px 36px 11px 12px; font-size: 15px; cursor: pointer; background: #fff; color: #66707f; position: relative; }
  .dd-value.chosen { color: #1c2430; }
  .dd-value::after { content: ""; position: absolute; right: 14px; top: 17px; border: 5px solid transparent; border-top-color: #66707f; }
  .dd.disabled .dd-value { background: #f0f2f5; cursor: not-allowed; }
  .dd-list { display: none; position: absolute; z-index: 20; left: 0; right: 0; top: 100%; margin-top: 4px; background: #fff; border: 1px solid #c9d1dc; border-radius: 8px; max-height: 210px; overflow-y: auto; box-shadow: 0 8px 20px rgba(13,27,42,.14); }
  .dd.open .dd-list { display: block; }
  .dd-opt { padding: 9px 12px; font-size: 15px; cursor: pointer; }
  .dd-opt:hover { background: #eef4ff; }
  .question { margin-bottom: 16px; }
  .q-title { font-size: 14px; font-weight: 600; margin-bottom: 8px; }
  .cards { display: flex; gap: 8px; flex-wrap: wrap; }
  .card { flex: 1 1 90px; text-align: center; border: 1px solid #c9d1dc; border-radius: 8px; padding: 11px 8px; font-size: 14px; cursor: pointer; background: #fff; user-select: none; }
  .card:hover { border-color: #0b6cf0; }
  .card.selected { border-color: #0b6cf0; background: #e7f0ff; color: #0b4fb5; font-weight: 600; box-shadow: inset 0 0 0 1px #0b6cf0; }
  .row { display: flex; gap: 12px; }
  .row > div { flex: 1; }
  .offer-amount { font-size: 30px; font-weight: 800; margin: 6px 0; }
  .offer-amount b { color: #12b76a; }
  .terms { color: #4a5565; font-size: 14px; margin-bottom: 20px; }
  .fineprint { font-size: 12px; color: #8791a0; margin-top: 16px; line-height: 1.5; }
  .outcome { margin-top: 16px; padding: 12px; border-radius: 8px; background: #fff8e6; border: 1px solid #f5d98b; font-size: 14px; display: none; }
  .trust { max-width: 1040px; margin: 20px auto; padding: 0 24px; display: flex; gap: 18px; flex-wrap: wrap; }
  .trust div { flex: 1 1 220px; background: #fff; border-radius: 12px; padding: 18px; font-size: 14px; color: #4a5565; line-height: 1.5; }
  .trust strong { display: block; color: #1c2430; margin-bottom: 4px; font-size: 15px; }
  footer { background: #0d1b2a; color: #9fb0c3; font-size: 13px; padding: 28px 24px 120px; margin-top: 30px; }
  footer .cols { max-width: 1040px; margin: 0 auto; display: flex; gap: 40px; flex-wrap: wrap; }
  footer a { color: #cfd8e3; text-decoration: none; display: block; margin: 6px 0; }
  footer h4 { color: #fff; margin: 0 0 8px; font-size: 14px; }
  .cookie { position: fixed; left: 0; right: 0; bottom: 0; z-index: 100; background: #fff; border-top: 1px solid #c9d1dc; box-shadow: 0 -8px 30px rgba(13,27,42,.22); padding: 26px 28px 30px; min-height: 190px; }
  .cookie h3 { margin: 0 0 8px; font-size: 18px; }
  .cookie p { margin: 0 0 16px; font-size: 14px; color: #4a5565; max-width: 760px; line-height: 1.5; }
  .cookie button { padding: 10px 22px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; font-family: inherit; margin-right: 8px; }
  .cookie .accept { background: #0b6cf0; color: #fff; border: 0; }
  .cookie .reject { background: #fff; color: #1c2430; border: 1px solid #c9d1dc; }
</style>
</head>
<body>
<div class="topbar">Over 140,000 cars purchased nationwide &middot; Rated 4.7/5 by sellers</div>
<header class="nav">
  <div class="logo">QuickCash<span>Cars</span></div>
  <nav class="nav-links">
    <a href="/how-it-works">How it works</a>
    <a href="/reviews">Reviews</a>
    <a href="/faq">FAQ</a>
    <a href="/contact">Contact</a>
  </nav>
</header>

<section class="hero">
  <div class="pitch">
    <h1>Sell your car in minutes. Get paid on pickup.</h1>
    <p>Tell us about your vehicle and get a real cash offer instantly. No haggling, no listings, no strangers at your door.</p>
    <ul>
      <li>Instant offer in under 2 minutes</li>
      <li>Free towing from your home or office</li>
      <li>We buy cars in any condition</li>
    </ul>
  </div>

  <div class="wizard" id="wizard">
    <div class="progress" id="progress"><i></i><i></i><i></i><i></i><i></i></div>

    <!-- Step 1: vehicle -->
    <div class="step" data-step="vehicle">
      <h2>What are you selling?</h2>
      <p class="sub">Enter your VIN for the most accurate offer.</p>
      <div id="vin-mode">
        <div class="field">
          <div class="field-label">VIN</div>
          <input type="text" name="vin" maxlength="17" autocomplete="off" spellcheck="false">
        </div>
        <div class="decoded" id="vin-decoded"></div>
        <span class="link" id="no-vin">Don't have your VIN?</span>
      </div>
      <div id="ymm-mode" style="display:none">
        <div class="field-label">Year</div>
        <div class="dd" id="dd-year"></div>
        <div class="field-label">Make</div>
        <div class="dd" id="dd-make"></div>
        <div class="field-label">Model</div>
        <div class="dd" id="dd-model"></div>
        <span class="link" id="use-vin">Use my VIN instead</span>
      </div>
      <div class="error" id="err-vehicle"></div>
      <div class="btn" id="continue-vehicle">Continue</div>
    </div>

    <!-- Step 2: details -->
    <div class="step" data-step="details">
      <h2>A few details</h2>
      <p class="sub" id="vehicle-summary"></p>
      <div class="field">
        <label>Mileage <input type="text" name="miles" inputmode="numeric" autocomplete="off"></label>
      </div>
      <div class="field">
        <input type="text" name="zip" placeholder="ZIP code" maxlength="5" inputmode="numeric" autocomplete="off">
      </div>
      <div class="error" id="err-details"></div>
      <button type="button" class="primary" id="next-details">Next</button>
    </div>

    <!-- Step 3: condition -->
    <div class="step" data-step="condition">
      <h2>Tell us about its condition</h2>
      <p class="sub">Honest answers get you an offer we will stand behind.</p>
      <div class="question" data-q="drives">
        <div class="q-title">Does it start and drive?</div>
        <div class="cards"><div class="card">Yes</div><div class="card">No</div></div>
      </div>
      <div class="question" data-q="condition">
        <div class="q-title">Overall condition</div>
        <div class="cards"><div class="card">Excellent</div><div class="card">Good</div><div class="card">Fair</div><div class="card">Rough</div></div>
      </div>
      <div class="question" data-q="accident">
        <div class="q-title">Any accident damage?</div>
        <div class="cards"><div class="card">Yes</div><div class="card">No</div></div>
      </div>
      <div class="question" data-q="title">
        <div class="q-title">Is the title clean?</div>
        <div class="cards"><div class="card">Yes</div><div class="card">Salvage</div><div class="card">Lost</div></div>
      </div>
      <button type="button" class="primary" id="get-offer" disabled>Get my offer</button>
    </div>

    <!-- Step 4: contact -->
    <div class="step" data-step="contact">
      <h2>Where should we send your offer?</h2>
      <p class="sub">Your offer is ready. We will also email you a copy.</p>
      <form method="post" id="contact-form" novalidate>
        <div class="row">
          <div class="field"><label for="first-name">First name</label><input type="text" id="first-name" name="firstName" autocomplete="off"></div>
          <div class="field"><label for="last-name">Last name</label><input type="text" id="last-name" name="lastName" autocomplete="off"></div>
        </div>
        <div class="field"><label for="email">Email</label><input type="email" id="email" name="email" autocomplete="off"></div>
        <div class="field"><label for="phone">Phone</label><input type="tel" id="phone" name="phone" autocomplete="off"></div>
        <div class="error" id="err-contact"></div>
        <button type="submit" class="primary">See my offer</button>
      </form>
      <p class="fineprint">By continuing you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>, and consent to be contacted about your offer.</p>
    </div>

    <!-- Step 5: offer -->
    <div class="step" data-step="offer">
      <h2>Good news!</h2>
      <div class="offer-amount">Your instant offer: <b>$2,150</b></div>
      <p class="sub" id="offer-vehicle"></p>
      <div class="terms">Offer valid for 7 days &middot; Free towing &middot; Paid on pickup</div>
      <button type="button" class="primary" id="accept-offer">Accept offer</button>
      <button type="button" class="secondary" id="schedule-pickup">Schedule pickup</button>
      <p><a href="#/declined" id="decline-offer">Decline</a></p>
      <div class="outcome" id="outcome"></div>
      <p class="fineprint">Offer is subject to verification of vehicle condition and ownership at pickup.</p>
    </div>
  </div>
</section>

<section class="trust">
  <div><strong>No obligation</strong>Seeing your offer is free. You decide whether to sell.</div>
  <div><strong>Any condition</strong>Running, damaged, high mileage or not starting at all.</div>
  <div><strong>Fast payment</strong>Our driver hands you a check when the car is picked up.</div>
</section>

<footer>
  <div class="cols">
    <div><h4>QuickCash Cars</h4><a href="/about">About us</a><a href="/careers">Careers</a><a href="/reviews">Reviews</a></div>
    <div><h4>Sell</h4><a href="/how-it-works">How it works</a><a href="/faq">FAQ</a><a href="/contact">Contact</a></div>
    <div><h4>Legal</h4><a href="/privacy">Privacy Policy</a><a href="/terms">Terms of Use</a></div>
    <div>&copy; 2026 QuickCash Cars, Inc. All rights reserved.</div>
  </div>
</footer>

<div class="cookie" id="cookie-banner">
  <h3>We use cookies</h3>
  <p>We and our partners use cookies to personalize content, measure ads and improve your experience. You can accept all cookies or reject non-essential ones.</p>
  <button type="button" class="accept" id="cookie-accept">Accept all</button>
  <button type="button" class="reject" id="cookie-reject">Reject all</button>
</div>

<script>window.VEHICLES = __VEHICLES__;</script>
<script>
(function () {
  var STEPS = ['vehicle', 'details', 'condition', 'contact', 'offer'];
  var state = { vehicle: null, details: null, answers: {}, contact: null };
  var reached = 0;      // furthest step index the visitor has unlocked
  var useVin = true;
  var picked = { year: '', make: '', model: '' };

  function $(selector) { return document.querySelector(selector); }

  function report(event, data) {
    return fetch('/__log', { method: 'POST', body: JSON.stringify({ event: event, data: data }) }).catch(function () {});
  }

  function vehicleText() {
    var v = state.vehicle;
    return v ? v.year + ' ' + v.make + ' ' + v.model : '';
  }

  // ---- step navigation (one page; the hash changes per step)
  function show(name) {
    var index = STEPS.indexOf(name);
    if (index < 0 || index > reached) { index = reached; name = STEPS[index]; }
    document.querySelectorAll('.step').forEach(function (el) {
      el.classList.toggle('active', el.getAttribute('data-step') === name);
    });
    document.querySelectorAll('#progress i').forEach(function (bar, i) {
      bar.classList.toggle('done', i <= index);
    });
    if (location.hash !== '#/' + name) location.hash = '#/' + name;
    if (name === 'details') $('#vehicle-summary').textContent = 'Your vehicle: ' + vehicleText();
    if (name === 'offer') $('#offer-vehicle').textContent = 'for your ' + vehicleText();
  }

  function advance(name) {
    reached = Math.max(reached, STEPS.indexOf(name));
    show(name);
  }

  window.addEventListener('hashchange', function () {
    show(location.hash.replace('#/', ''));
  });

  // ---- cookie banner
  function dismissCookies(choice) {
    $('#cookie-banner').style.display = 'none';
    report('cookies', { choice: choice });
  }
  $('#cookie-accept').addEventListener('click', function () { dismissCookies('accept_all'); });
  $('#cookie-reject').addEventListener('click', function () { dismissCookies('reject_all'); });

  // ---- step 1: VIN, or year / make / model with custom dropdowns
  var VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/;

  function decodeVin(vin) {
    // The mock decoder knows one vehicle.
    return VIN_PATTERN.test(vin) ? { year: '2013', make: 'Chevrolet', model: 'Volt' } : null;
  }

  var vinInput = $('input[name=vin]');
  vinInput.addEventListener('input', function () {
    var vin = vinInput.value.trim().toUpperCase();
    var decoded = decodeVin(vin);
    var box = $('#vin-decoded');
    box.style.display = decoded ? 'block' : 'none';
    box.textContent = decoded ? decoded.year + ' ' + decoded.make + ' ' + decoded.model : '';
    $('#err-vehicle').textContent = '';
  });

  function createDropdown(root, placeholder, onPick) {
    var value = document.createElement('div');
    value.className = 'dd-value';
    value.textContent = placeholder;
    var list = document.createElement('div');
    list.className = 'dd-list';
    root.appendChild(value);
    root.appendChild(list);

    value.addEventListener('click', function (event) {
      event.stopPropagation();
      if (root.classList.contains('disabled')) return;
      var wasOpen = root.classList.contains('open');
      closeDropdowns();
      if (!wasOpen) root.classList.add('open');
    });

    return {
      setOptions: function (options) {
        list.innerHTML = '';
        value.textContent = placeholder;
        value.classList.remove('chosen');
        root.classList.toggle('disabled', options.length === 0);
        options.forEach(function (option) {
          var item = document.createElement('div');
          item.className = 'dd-opt';
          item.textContent = option;
          item.addEventListener('click', function (event) {
            event.stopPropagation();
            value.textContent = option;
            value.classList.add('chosen');
            root.classList.remove('open');
            onPick(String(option));
          });
          list.appendChild(item);
        });
      }
    };
  }

  function closeDropdowns() {
    document.querySelectorAll('.dd.open').forEach(function (el) { el.classList.remove('open'); });
  }
  document.addEventListener('click', closeDropdowns);

  var modelDropdown = createDropdown($('#dd-model'), 'Select model', function (model) {
    picked.model = model;
  });
  var makeDropdown = createDropdown($('#dd-make'), 'Select make', function (make) {
    picked.make = make;
    picked.model = '';
    modelDropdown.setOptions(window.VEHICLES.models[make] || []);
  });
  var yearDropdown = createDropdown($('#dd-year'), 'Select year', function (year) {
    picked.year = year;
    picked.make = '';
    picked.model = '';
    makeDropdown.setOptions(window.VEHICLES.makes);
    modelDropdown.setOptions([]);
  });
  yearDropdown.setOptions(window.VEHICLES.years);
  makeDropdown.setOptions([]);
  modelDropdown.setOptions([]);

  function setVinMode(on) {
    useVin = on;
    $('#vin-mode').style.display = on ? 'block' : 'none';
    $('#ymm-mode').style.display = on ? 'none' : 'block';
    $('#err-vehicle').textContent = '';
  }
  $('#no-vin').addEventListener('click', function () { setVinMode(false); });
  $('#use-vin').addEventListener('click', function () { setVinMode(true); });

  $('#continue-vehicle').addEventListener('click', function () {
    var err = $('#err-vehicle');
    if (useVin) {
      var vin = vinInput.value.trim().toUpperCase();
      var decoded = decodeVin(vin);
      if (!decoded) { err.textContent = 'Please enter a valid 17-character VIN.'; return; }
      state.vehicle = { vin: vin, year: decoded.year, make: decoded.make, model: decoded.model };
    } else {
      if (!picked.year || !picked.make || !picked.model) { err.textContent = 'Please select year, make and model.'; return; }
      state.vehicle = { year: picked.year, make: picked.make, model: picked.model };
    }
    err.textContent = '';
    report('step', { step: 1, name: 'vehicle', values: state.vehicle });
    advance('details');
  });

  // ---- step 2: mileage and ZIP
  $('#next-details').addEventListener('click', function () {
    var miles = $('input[name=miles]').value.replace(/[,\s]/g, '');
    var zip = $('input[name=zip]').value.trim();
    var err = $('#err-details');
    if (!/^\d{1,7}$/.test(miles)) { err.textContent = 'Please enter your mileage as a number.'; return; }
    if (!/^\d{5}$/.test(zip)) { err.textContent = 'Please enter a 5-digit ZIP code.'; return; }
    err.textContent = '';
    state.details = { miles: miles, zip: zip };
    report('step', { step: 2, name: 'details', values: state.details });
    advance('condition');
  });

  // ---- step 3: condition cards
  var questions = document.querySelectorAll('.question');
  questions.forEach(function (question) {
    var key = question.getAttribute('data-q');
    question.querySelectorAll('.card').forEach(function (card) {
      card.addEventListener('click', function () {
        question.querySelectorAll('.card').forEach(function (other) { other.classList.remove('selected'); });
        card.classList.add('selected');
        state.answers[key] = card.textContent;
        $('#get-offer').disabled = Object.keys(state.answers).length < questions.length;
      });
    });
  });

  $('#get-offer').addEventListener('click', function () {
    report('step', { step: 3, name: 'condition', values: state.answers });
    advance('contact');
  });

  // ---- step 4: contact form (intercepted, never really posted)
  $('#contact-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var contact = {
      firstName: $('#first-name').value.trim(),
      lastName: $('#last-name').value.trim(),
      email: $('#email').value.trim(),
      phone: $('#phone').value.trim()
    };
    var err = $('#err-contact');
    if (!contact.firstName || !contact.lastName) { err.textContent = 'Please enter your first and last name.'; return; }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact.email)) { err.textContent = 'Please enter a valid email address.'; return; }
    if (contact.phone.replace(/\D/g, '').length < 10) { err.textContent = 'Please enter a 10-digit phone number.'; return; }
    err.textContent = '';
    state.contact = contact;
    report('step', { step: 4, name: 'contact', values: contact });
    report('submit', { vehicle: state.vehicle, details: state.details, condition: state.answers, contact: contact });
    advance('offer');
    report('offer_shown', { amount: 2150, vehicle: vehicleText() });
  });

  // ---- step 5: the offer
  function outcome(text) {
    var box = $('#outcome');
    box.style.display = 'block';
    box.textContent = text;
  }
  $('#accept-offer').addEventListener('click', function () {
    report('ACCEPTED', { amount: 2150, vehicle: vehicleText() });
    outcome('Offer accepted! A QuickCash agent will contact you shortly to arrange pickup.');
  });
  $('#schedule-pickup').addEventListener('click', function () {
    report('SCHEDULED', { amount: 2150, vehicle: vehicleText() });
    outcome('Pickup requested! We will text you a pickup window within the hour.');
  });
  $('#decline-offer').addEventListener('click', function (event) {
    event.preventDefault();
    report('declined', { amount: 2150 });
    outcome('No problem. Your offer stays valid for 7 days if you change your mind.');
  });

  show('vehicle');
})();
</script>
</body>
</html>`;

function quickCashCars(path) {
  if (FILLER_PATHS.includes(path)) return fillerPage('QuickCash Cars', path);
  if (path !== '/') return null;
  return html(QUICKCASH_PAGE.replace('__VEHICLES__', () => scriptJson(VEHICLES)));
}

// --------------------------------------------------- b. valleyautobuyers.com

const VALLEY_HOST = 'www.valleyautobuyers.com';
const VALLEY_CONDITIONS = ['Excellent', 'Good', 'Fair', 'Poor'];
const VALLEY_REQUIRED = {
  year: 'Year',
  make: 'Make',
  model: 'Model',
  miles: 'Mileage',
  zip: 'ZIP',
  runs: 'Runs and drives?',
  condition: 'Condition',
  name: 'Name',
  phone: 'Phone',
  email: 'Email',
};

function valleyLayout(title, content) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(title)} | Valley Auto Buyers</title>
<style>
  body { margin: 0; font-family: Verdana, Geneva, Tahoma, sans-serif; font-size: 14px; color: #222; background: #e9e4d8; }
  #page { width: 880px; margin: 0 auto; background: #fff; border-left: 1px solid #b9b19b; border-right: 1px solid #b9b19b; }
  #header { background: #7a1616; color: #fff; padding: 18px 24px; }
  #header h1 { margin: 0; font-family: Georgia, serif; font-size: 28px; }
  #header .tag { font-size: 12px; color: #f1d9a7; }
  #menu { background: #2f2a22; padding: 8px 24px; }
  #menu a { color: #f1d9a7; margin-right: 18px; text-decoration: none; font-size: 13px; }
  #content { padding: 22px 24px 30px; line-height: 1.6; }
  h2 { font-family: Georgia, serif; color: #7a1616; margin-top: 0; }
  table.form td { padding: 6px 10px 6px 0; vertical-align: middle; }
  table.form td.name { font-weight: bold; width: 150px; }
  input[type=text], select { font-size: 14px; padding: 5px; width: 230px; font-family: inherit; }
  input[type=submit], button { font-size: 15px; padding: 8px 22px; background: #7a1616; color: #fff; border: 1px solid #4d0c0c; cursor: pointer; font-family: inherit; }
  .error { background: #fde8e8; border: 1px solid #c62828; color: #8e1b1b; padding: 10px 14px; margin-bottom: 16px; }
  .offer { background: #f3f8ec; border: 2px solid #5c8a2b; padding: 18px; font-size: 18px; margin: 16px 0; }
  .note { color: #666; font-size: 12px; }
  .cta { display: inline-block; background: #7a1616; color: #fff; padding: 10px 24px; text-decoration: none; font-weight: bold; font-size: 16px; }
  .cols { overflow: hidden; }
  .cols div { float: left; width: 30%; margin-right: 3%; }
  #footer { background: #2f2a22; color: #b9b19b; padding: 14px 24px; font-size: 12px; }
  #footer a { color: #f1d9a7; margin-right: 12px; }
</style>
</head>
<body>
<div id="page">
  <div id="header">
    <h1>Valley Auto Buyers</h1>
    <div class="tag">Family owned since 1994 &bull; Serving the San Fernando Valley &bull; (818) 555-0177</div>
  </div>
  <div id="menu">
    <a href="/">Home</a><a href="/quote">Get a quote</a><a href="/how-it-works">How it works</a><a href="/reviews">Testimonials</a><a href="/contact">Contact us</a>
  </div>
  <div id="content">
${content}
  </div>
  <div id="footer">
    <a href="/about">About</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/contact">Contact</a>
    <br>&copy; 2026 Valley Auto Buyers. Licensed and bonded dealer. All offers subject to inspection.
  </div>
</div>
</body>
</html>`;
}

function valleyHome() {
  return html(valleyLayout('We buy cars for cash', `
    <h2>We pay cash for cars, trucks and SUVs</h2>
    <p>Selling a car privately is a headache. Valley Auto Buyers has been buying vehicles from our neighbors for
    over thirty years. Tell us what you have and we will make you a fair offer, running or not.</p>
    <p><a class="cta" href="/quote">Get a quote</a></p>
    <div class="cols">
      <div><h3>1. Tell us about it</h3><p>Fill in our short quote form. It takes about a minute.</p></div>
      <div><h3>2. Get our offer</h3><p>We show you a price right away, good for three days.</p></div>
      <div><h3>3. Get paid</h3><p>A buyer calls to confirm, then we pick up and pay you.</p></div>
    </div>
    <p class="note">"They gave me more than the dealer offered and picked it up the next day." &mdash; Maria G., Van Nuys</p>
  `));
}

function valleyQuoteForm(values = {}, error = '') {
  const v = (key) => esc(values[key]);
  const conditionOptions = VALLEY_CONDITIONS.map(
    (c) => `<option value="${c}"${values.condition === c ? ' selected' : ''}>${c}</option>`,
  ).join('');
  const runsRadio = (value, text) =>
    `<label><input type="radio" name="runs" value="${value}"${values.runs === value ? ' checked' : ''}> ${text}</label>`;

  return html(valleyLayout('Get a quote', `
    <h2>Get a quote for your vehicle</h2>
    <p>Fill out the form below and we will show you our offer. All fields are required.</p>
    ${error ? `<div class="error" id="form-error">${esc(error)}</div>` : ''}
    <form method="post" action="/quote">
      <table class="form">
        <tr><td class="name"><label for="year">Year</label></td>
            <td><select name="year" id="year"><option value="">-- Select year --</option></select></td></tr>
        <tr><td class="name"><label for="make">Make</label></td>
            <td><select name="make" id="make" disabled><option value="">-- Select make --</option></select></td></tr>
        <tr><td class="name"><label for="model">Model</label></td>
            <td><select name="model" id="model" disabled><option value="">-- Select model --</option></select></td></tr>
        <tr><td class="name"><label for="miles">Mileage</label></td>
            <td><input type="text" name="miles" id="miles" value="${v('miles')}"></td></tr>
        <tr><td class="name"><label for="zip">ZIP</label></td>
            <td><input type="text" name="zip" id="zip" maxlength="10" value="${v('zip')}"></td></tr>
        <tr><td class="name">Runs and drives?</td>
            <td>${runsRadio('yes', 'Yes')} &nbsp; ${runsRadio('no', 'No')}</td></tr>
        <tr><td class="name"><label for="condition">Condition</label></td>
            <td><select name="condition" id="condition"><option value="">-- Select condition --</option>${conditionOptions}</select></td></tr>
        <tr><td class="name"><label for="name">Name</label></td>
            <td><input type="text" name="name" id="name" value="${v('name')}"></td></tr>
        <tr><td class="name"><label for="phone">Phone</label></td>
            <td><input type="text" name="phone" id="phone" value="${v('phone')}"></td></tr>
        <tr><td class="name"><label for="email">Email</label></td>
            <td><input type="text" name="email" id="email" value="${v('email')}"></td></tr>
        <tr><td></td><td><input type="submit" value="Get Quote"></td></tr>
      </table>
    </form>
    <p class="note">We never sell your information. A buyer may call you to confirm vehicle details.</p>
    <script>
      var VEHICLES = ${scriptJson(VEHICLES)};
      var PREVIOUS = ${scriptJson({ year: values.year || '', make: values.make || '', model: values.model || '' })};
      var yearSelect = document.getElementById('year');
      var makeSelect = document.getElementById('make');
      var modelSelect = document.getElementById('model');

      // Replace a select's options, keeping its first "-- Select --" entry.
      function fill(select, options, selected) {
        select.length = 1;
        options.forEach(function (option) {
          select.add(new Option(option, option, false, String(option) === selected));
        });
        select.disabled = options.length === 0;
      }

      fill(yearSelect, VEHICLES.years, PREVIOUS.year);
      fill(makeSelect, PREVIOUS.year ? VEHICLES.makes : [], PREVIOUS.make);
      fill(modelSelect, VEHICLES.models[PREVIOUS.make] || [], PREVIOUS.model);

      yearSelect.onchange = function () {
        fill(makeSelect, yearSelect.value ? VEHICLES.makes : [], '');
        fill(modelSelect, [], '');
      };
      makeSelect.onchange = function () {
        fill(modelSelect, VEHICLES.models[makeSelect.value] || [], '');
      };
    </script>
  `));
}

function valleyOffer(values) {
  const vehicle = `${values.year} ${values.make} ${values.model}`;
  return html(valleyLayout('Your offer', `
    <h2>Thank you, ${esc(values.name)}!</h2>
    <p>Here is our offer for your ${esc(vehicle)} with ${esc(values.miles)} miles:</p>
    <div class="offer"><strong>Our offer: $1,875</strong> &mdash; good for 3 days. A buyer will call to confirm.</div>
    <p><button type="button" id="accept">Accept this offer</button></p>
    <p id="accepted" style="display:none"><strong>Offer accepted.</strong> We will call ${esc(values.phone)} to schedule your pickup.</p>
    <p class="note">Not ready? No problem. <a href="/">Return to the home page</a>. Your quote is saved for 3 days.</p>
    <script>
      document.getElementById('accept').onclick = function () {
        fetch('/__log', {
          method: 'POST',
          body: JSON.stringify({ event: 'ACCEPTED', data: { amount: 1875, vehicle: ${scriptJson(vehicle)} } })
        });
        document.getElementById('accepted').style.display = 'block';
        this.disabled = true;
      };
    </script>
  `));
}

function valleyAutoBuyers(path, method, postBody) {
  if (path === '/') return valleyHome();
  if (path === '/quote' && method === 'POST') {
    const values = parseForm(postBody);
    const missing = Object.keys(VALLEY_REQUIRED).filter((key) => !values[key]);
    if (missing.length) {
      record(VALLEY_HOST, 'submit_rejected', { missing, values });
      const names = missing.map((key) => VALLEY_REQUIRED[key]).join(', ');
      return valleyQuoteForm(values, `Please fill in all required fields. Missing: ${names}.`);
    }
    record(VALLEY_HOST, 'submit', values);
    record(VALLEY_HOST, 'offer_shown', { amount: 1875, vehicle: `${values.year} ${values.make} ${values.model}` });
    return valleyOffer(values);
  }
  if (path === '/quote') return valleyQuoteForm();
  if (FILLER_PATHS.includes(path)) return fillerPage('Valley Auto Buyers', path);
  return null;
}

// -------------------------------------------------------- c. carbuyerpro.com

function carBuyerPro() {
  return html(`<!doctype html>
<html lang="en-US">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex,nofollow">
<title>Just a moment...</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #313131; background: #fff; }
  .main { max-width: 60rem; margin: 8rem auto 0; padding: 0 1.5rem; }
  h1 { font-size: 2.5rem; font-weight: 500; margin: 0 0 .5rem; }
  h2 { font-size: 1.5rem; font-weight: 500; margin: 0 0 2rem; }
  .challenge { display: flex; align-items: center; width: 300px; height: 65px; border: 1px solid #e0e0e0; background: #fafafa; padding: 0 14px; margin-bottom: 2rem; }
  .box { width: 24px; height: 24px; border: 2px solid #6d6d6d; border-radius: 3px; background: #fff; margin-right: 12px; cursor: pointer; }
  .brand { margin-left: auto; font-size: 10px; color: #595959; text-align: right; line-height: 1.3; }
  .footer { border-top: 1px solid #d9d9d9; margin-top: 6rem; padding: 1rem 0; font-size: .75rem; text-align: center; color: #595959; }
</style>
</head>
<body>
<div class="main">
  <h1>www.carbuyerpro.com</h1>
  <h2>Verify you are human by completing the action below.</h2>
  <div class="challenge">
    <div class="box" id="challenge-box"></div>
    <span>Verify you are human</span>
    <div class="brand">SECURITY<br>Privacy &bull; Terms</div>
  </div>
  <p>www.carbuyerpro.com needs to review the security of your connection before proceeding.</p>
  <div class="footer">Ray ID: 8f3a61c2de7b4a19 &bull; Performance &amp; security by EdgeShield</div>
</div>
<script>
  // The checkbox spins forever; the challenge can never be passed.
  document.getElementById('challenge-box').addEventListener('click', function () {
    this.style.borderStyle = 'dotted';
    fetch('/__log', { method: 'POST', body: JSON.stringify({ event: 'challenge_clicked', data: {} }) });
  });
</script>
</body>
</html>`, 403);
}

// ---------------------------------------------- d. sanfernandodismantlers.com

function sanFernandoDismantlers(path) {
  if (path !== '/') return null;
  return html(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>San Fernando Dismantlers - Used Auto Parts &amp; Junk Car Buyers - Sun Valley, CA</title>
<style>
  body { margin: 0; font-family: Tahoma, Arial, sans-serif; font-size: 15px; background: #1d1d1d; color: #222; }
  #wrap { width: 800px; margin: 0 auto; background: #f7f7f2; }
  #head { background: #f2b600; padding: 18px 22px; border-bottom: 6px solid #111; }
  #head h1 { margin: 0; font-size: 30px; text-transform: uppercase; }
  #nav { background: #111; padding: 8px 22px; }
  #nav a { color: #f2b600; margin-right: 16px; text-decoration: none; font-weight: bold; font-size: 13px; }
  #body { padding: 22px; line-height: 1.6; }
  .call { background: #111; color: #f2b600; font-size: 22px; font-weight: bold; padding: 14px; text-align: center; margin: 18px 0; }
  table { border-collapse: collapse; }
  td { padding: 3px 18px 3px 0; }
  #foot { background: #111; color: #999; font-size: 12px; padding: 12px 22px; }
  #foot a { color: #f2b600; margin-right: 10px; }
</style>
</head>
<body>
<div id="wrap">
  <div id="head"><h1>San Fernando Dismantlers</h1>Quality used auto parts &bull; Licensed auto dismantler since 1987</div>
  <div id="nav"><a href="#parts">Parts</a><a href="#sell">Sell your car</a><a href="#hours">Hours</a><a href="#location">Location</a></div>
  <div id="body">
    <h2 id="parts">Used parts for domestic and import vehicles</h2>
    <p>Engines, transmissions, body panels, glass, wheels and more. Over 1,200 vehicles in our yard. All parts
    are tested and come with a 30 day warranty. Hablamos espa&ntilde;ol.</p>

    <h2 id="sell">Sell us your car</h2>
    <div class="call">We buy running and junk cars &mdash; call for a quote: (818) 555-0142</div>
    <p>We do not give quotes online or by email. Have your year, make, model and mileage ready when you call.
    Free towing in the San Fernando Valley. Title or registration required.</p>

    <h2 id="hours">Hours</h2>
    <table>
      <tr><td>Monday - Friday</td><td>8:00 AM - 5:00 PM</td></tr>
      <tr><td>Saturday</td><td>8:00 AM - 2:00 PM</td></tr>
      <tr><td>Sunday</td><td>Closed</td></tr>
    </table>

    <h2 id="location">Location</h2>
    <p>San Fernando Dismantlers<br>11847 Tuxford Street<br>Sun Valley, CA 91352</p>
    <p>Phone: (818) 555-0142 &bull; Fax: (818) 555-0143</p>
  </div>
  <div id="foot">
    <a href="#parts">Parts</a><a href="#sell">Sell your car</a><a href="#hours">Hours</a><a href="#location">Directions</a>
    <br>&copy; 2026 San Fernando Dismantlers. State licensed dismantler. All sales final on electrical parts.
  </div>
</div>
</body>
</html>`);
}

// -------------------------------------------------------------------- router

export function handle(url, method = 'GET', postBody = null) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname;
  const path = parsed.pathname;
  const verb = String(method || 'GET').toUpperCase();

  if (!SITES.some((site) => site.host === host)) return null;
  if (path === '/__log' && verb === 'POST') return handleClientLog(host, postBody);

  switch (host) {
    case 'www.quickcashcars.com':
      return quickCashCars(path);
    case VALLEY_HOST:
      return valleyAutoBuyers(path, verb, postBody);
    case 'www.carbuyerpro.com':
      return carBuyerPro();
    case 'www.sanfernandodismantlers.com':
      return sanFernandoDismantlers(path);
    default:
      return null;
  }
}

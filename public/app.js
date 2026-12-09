const form = document.querySelector('#load-form');
const receiptInput = document.querySelector('#receipt');
const receiptPreview = document.querySelector('#receipt-preview');
const receiptUpload = document.querySelector('.receipt-upload');
const changePhoto = document.querySelector('#change-photo');
const signatureCanvas = document.querySelector('#signature-pad');
const signatureContext = signatureCanvas ? signatureCanvas.getContext('2d') : null;
const signatureWrap = document.querySelector('.signature-wrap');
const signatureData = document.querySelector('#signature-data');
const errorMessage = document.querySelector('#form-error');
const loadList = document.querySelector('#load-list');
const clearSignatureButton = document.querySelector('#clear-signature');
const tonsInput = document.querySelector('#tons');
const amountInput = document.querySelector('#amount');
const amountHint = document.querySelector('#amount-hint');
const submitButton = document.querySelector('#submit-button');
const saveStatus = document.querySelector('#save-status');
const buyerTypeInputs = document.querySelectorAll('input[name="buyerType"]');
const statusOrder = ['Pending', 'Paid', 'Disputed'];
const filterButtons = document.querySelectorAll('.filter-button');
const statCards = document.querySelectorAll('.stat-card[data-sort]');
const sortMessage = document.querySelector('#sort-message');
const filterEmpty = document.querySelector('#filter-empty');
const loadSearch = document.querySelector('#load-search');
const maximumReceiptSize = 5 * 1024 * 1024;
const receiptSizeMessage = 'Receipt image must be 5 MB or smaller. Please choose a smaller photo.';
let drawing = false;
let hasSignature = false;
let currentReceiptUrl = null;
let activeFilter = 'All';
let activeSort = 'recent';
let activeSearch = '';

const todayDate = document.querySelector('#today-date');
if (todayDate) {
  todayDate.textContent = new Intl.DateTimeFormat('en-KE', {
    timeZone: 'Africa/Nairobi',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(new Date());
}

function formatNumber(value) {
  return Number(value).toLocaleString('en-KE', { maximumFractionDigits: 2 });
}

function rejectOversizedReceipt() {
  receiptInput.value = '';
  if (currentReceiptUrl) URL.revokeObjectURL(currentReceiptUrl);
  currentReceiptUrl = null;
  receiptPreview.removeAttribute('src');
  receiptUpload.classList.remove('has-image');
  changePhoto.hidden = true;
  showError(receiptSizeMessage);
}

function resizeSignatureCanvas() {
  if (!signatureCanvas) return;
  const bounds = signatureCanvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const pixelRatio = window.devicePixelRatio || 1;
  const previousSignature = hasSignature ? signatureCanvas.toDataURL('image/png') : null;
  signatureCanvas.width = Math.round(bounds.width * pixelRatio);
  signatureCanvas.height = Math.round(bounds.height * pixelRatio);
  signatureContext.scale(pixelRatio, pixelRatio);
  signatureContext.strokeStyle = '#294f37';
  signatureContext.lineWidth = 2;
  signatureContext.lineCap = 'round';
  signatureContext.lineJoin = 'round';
  if (previousSignature) {
    const image = new Image();
    image.onload = () => signatureContext.drawImage(image, 0, 0, bounds.width, bounds.height);
    image.src = previousSignature;
  }
}

if (signatureCanvas) {
  function pointerPosition(event) {
    const bounds = signatureCanvas.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  function stopDrawing() {
    if (!drawing) return;
    drawing = false;
    signatureContext.closePath();
    signatureData.value = signatureCanvas.toDataURL('image/png');
  }

  signatureCanvas.addEventListener('pointerdown', (event) => {
    drawing = true;
    signatureCanvas.setPointerCapture(event.pointerId);
    const point = pointerPosition(event);
    signatureContext.beginPath();
    signatureContext.moveTo(point.x, point.y);
    signatureContext.lineTo(point.x + 0.1, point.y + 0.1);
    signatureContext.stroke();
    hasSignature = true;
    signatureWrap.classList.add('has-signature');
  });

  signatureCanvas.addEventListener('pointermove', (event) => {
    if (!drawing) return;
    const point = pointerPosition(event);
    signatureContext.lineTo(point.x, point.y);
    signatureContext.stroke();
  });

  signatureCanvas.addEventListener('pointerup', stopDrawing);
  signatureCanvas.addEventListener('pointercancel', stopDrawing);
  window.addEventListener('resize', resizeSignatureCanvas);
  resizeSignatureCanvas();
  if (signatureData.value) {
    hasSignature = true;
    signatureWrap.classList.add('has-signature');
    const savedSignature = new Image();
    savedSignature.onload = () => {
      const bounds = signatureCanvas.getBoundingClientRect();
      signatureContext.drawImage(savedSignature, 0, 0, bounds.width, bounds.height);
    };
    savedSignature.src = signatureData.value;
  }
}

if (clearSignatureButton) {
  clearSignatureButton.addEventListener('click', () => {
    signatureContext.clearRect(0, 0, signatureCanvas.width, signatureCanvas.height);
    signatureData.value = '';
    hasSignature = false;
    signatureWrap.classList.remove('has-signature');
  });
}

if (receiptInput) {
  receiptInput.addEventListener('change', () => {
    const [file] = receiptInput.files;
    if (!file) return;
    if (file.size > maximumReceiptSize) {
      rejectOversizedReceipt();
      return;
    }
    if (errorMessage.textContent === receiptSizeMessage) errorMessage.hidden = true;
    if (currentReceiptUrl) URL.revokeObjectURL(currentReceiptUrl);
    currentReceiptUrl = URL.createObjectURL(file);
    receiptPreview.src = currentReceiptUrl;
    receiptUpload.classList.add('has-image');
    changePhoto.hidden = false;
  });
}

function updateStats(stats) {
  document.querySelector('#stat-loads').textContent = stats.totalLoads;
  document.querySelector('#stat-tons').textContent = formatNumber(stats.totalTons);
  document.querySelector('#stat-amount').textContent = formatNumber(stats.totalAmount);
}

function updateCalculatedAmount() {
  if (!form) return;
  const selectedBuyer = form.querySelector('input[name="buyerType"]:checked');
  if (!selectedBuyer) {
    amountInput.value = '';
    amountHint.textContent = 'Choose a buyer type to calculate the total.';
    return;
  }

  const rate = Number(selectedBuyer.dataset.rate);
  const tons = Number(tonsInput.value);
  if (!tonsInput.value || !Number.isFinite(tons) || tons <= 0) {
    amountInput.value = '';
    amountHint.textContent = `KES ${rate} per ton`;
    return;
  }

  amountInput.value = (Math.round(tons * rate * 100) / 100).toFixed(2);
  amountHint.textContent = `${formatNumber(tons)} tons × KES ${rate} per ton`;
}

if (tonsInput) tonsInput.addEventListener('input', updateCalculatedAmount);
for (const input of buyerTypeInputs) {
  input.addEventListener('change', updateCalculatedAmount);
}

function applyLoadView() {
  const items = Array.from(loadList.querySelectorAll('.load-item'));
  const sorters = {
    recent: (left, right) => new Date(right.dataset.createdAt) - new Date(left.dataset.createdAt),
    tons: (left, right) => Number(right.dataset.tons) - Number(left.dataset.tons),
    amount: (left, right) => Number(right.dataset.amount) - Number(left.dataset.amount),
  };
  items.sort(sorters[activeSort]);

  const visibleCount = items.filter((item) => {
    const matchesStatus = activeFilter === 'All' || item.dataset.status === activeFilter;
    const lorryNumber = item.querySelector('.load-lorry').textContent.toLocaleLowerCase();
    return matchesStatus && lorryNumber.includes(activeSearch);
  }).length;
  for (const item of items) {
    const matchesStatus = activeFilter === 'All' || item.dataset.status === activeFilter;
    const matchesSearch = item.querySelector('.load-lorry').textContent.toLocaleLowerCase().includes(activeSearch);
    item.hidden = !matchesStatus || !matchesSearch;
    loadList.appendChild(item);
  }

  const emptyState = loadList.querySelector('#empty-state');
  if (emptyState) emptyState.hidden = items.length > 0 || activeFilter !== 'All' || Boolean(activeSearch);
  if (filterEmpty) {
    filterEmpty.textContent = activeSearch
      ? 'No loads match your search.'
      : 'No loads with this payment status yet.';
    filterEmpty.hidden = visibleCount > 0 || (activeFilter === 'All' && items.length === 0 && !activeSearch);
  }

  for (const button of filterButtons) {
    const filter = button.dataset.filter;
    const count = filter === 'All'
      ? items.length
      : items.filter((item) => item.dataset.status === filter).length;
    button.querySelector('.filter-count').textContent = count;
    const isActive = filter === activeFilter;
    button.classList.toggle('is-active', isActive);
    button.setAttribute('aria-pressed', String(isActive));
  }

  const sortLabels = { recent: 'Newest first', tons: 'Highest tonnage', amount: 'Highest amount' };
  if (sortMessage) sortMessage.textContent = sortLabels[activeSort];
  for (const card of statCards) {
    card.setAttribute('aria-pressed', String(card.dataset.sort === activeSort));
  }
}

function makeLoadItem(load) {
  const item = document.createElement('article');
  item.className = 'load-item';
  item.dataset.id = load.id;
  item.dataset.status = load.status;
  item.dataset.createdAt = load.createdAt;
  item.dataset.tons = load.tons;
  item.dataset.amount = load.amount;

  const top = document.createElement('div');
  top.className = 'load-item-top';
  const identity = document.createElement('div');
  identity.className = 'load-identity';
  const thumbnail = load.receipt ? document.createElement('img') : document.createElement('span');
  thumbnail.className = `load-thumb${load.receipt ? '' : ' thumb-placeholder'}`;
  if (load.receipt) {
    thumbnail.src = load.receipt;
    thumbnail.alt = `Receipt for ${load.lorryNumber}`;
  } else {
    const receiptIcon = document.createElement('i');
    receiptIcon.className = 'fa-solid fa-receipt';
    receiptIcon.setAttribute('aria-hidden', 'true');
    thumbnail.append(receiptIcon);
  }
  const details = document.createElement('div');
  details.className = 'load-details';
  const lorry = document.createElement('span');
  lorry.className = 'load-lorry';
  lorry.textContent = load.lorryNumber;
  const date = document.createElement('span');
  date.className = 'load-date';
  date.textContent = new Intl.DateTimeFormat('en-KE', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(load.createdAt));
  const buyerType = load.buyerType === 'company' ? 'company' : 'private';
  item.dataset.buyerType = buyerType;
  const buyerLabel = document.createElement('span');
  buyerLabel.className = `buyer-label buyer-${buyerType}`;
  const buyerIcon = document.createElement('i');
  buyerIcon.className = `fa-solid ${buyerType === 'company' ? 'fa-building' : 'fa-user'}`;
  buyerIcon.setAttribute('aria-hidden', 'true');
  buyerLabel.append(buyerIcon, document.createTextNode(` ${buyerType === 'company' ? 'Company' : 'Private'} · KES ${load.buyerRate}/ton`));
  details.append(lorry, date, buyerLabel);
  identity.append(thumbnail, details);

  const status = document.createElement('button');
  status.type = 'button';
  status.className = `status-chip status-${load.status.toLowerCase()}`;
  status.dataset.status = load.status;
  status.setAttribute('aria-label', `Payment status ${load.status}. Tap to change`);
  const dot = document.createElement('span');
  dot.className = 'status-dot';
  const cycle = document.createElement('span');
  cycle.className = 'status-cycle';
  const cycleIcon = document.createElement('i');
  cycleIcon.className = 'fa-solid fa-rotate';
  cycleIcon.setAttribute('aria-hidden', 'true');
  cycle.append(cycleIcon);
  status.append(dot, document.createTextNode(load.status), cycle);
  top.append(identity, status);

  const bottom = document.createElement('div');
  bottom.className = 'load-item-bottom';
  const metrics = document.createElement('div');
  metrics.className = 'load-metrics';
  const tons = document.createElement('span');
  const tonsValue = document.createElement('strong');
  tonsValue.textContent = formatNumber(load.tons);
  tons.append(tonsValue, document.createTextNode(' tons'));
  const divider = document.createElement('span');
  divider.className = 'metric-divider';
  const amount = document.createElement('span');
  const currency = document.createElement('small');
  currency.textContent = 'KES';
  const amountValue = document.createElement('strong');
  amountValue.textContent = ` ${formatNumber(load.amount)}`;
  amount.append(currency, amountValue);
  metrics.append(tons, divider, amount);
  let signature;
  if (load.signature) {
    signature = document.createElement('img');
    signature.className = 'load-signature';
    signature.src = load.signature;
    signature.alt = `Signature for ${load.lorryNumber}`;
  } else {
    signature = document.createElement('span');
    signature.className = 'unsigned-label';
    signature.textContent = 'NO SIGNATURE';
  }
  bottom.append(metrics, signature);
  item.append(top, bottom);
  return item;
}

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.hidden = false;
}

if (form && submitButton) {
  const submitLabel = submitButton.querySelector('span');
  form.addEventListener('submit', (event) => {
    const [file] = receiptInput.files || [];
    if (file && file.size > maximumReceiptSize) {
      event.preventDefault();
      rejectOversizedReceipt();
      return;
    }
    submitButton.disabled = true;
    submitLabel.textContent = 'Saving...';
    if (saveStatus) {
      saveStatus.textContent = file
        ? 'Saving your load and receipt. Please wait...'
        : 'Saving your load. Please wait...';
    }
  });
  window.addEventListener('pageshow', () => {
    submitButton.disabled = false;
    submitLabel.textContent = 'Save this load';
    if (saveStatus) saveStatus.textContent = 'Your load will be saved securely.';
  });
}

if (loadList) {
  for (const button of filterButtons) {
    button.addEventListener('click', () => {
      activeFilter = button.dataset.filter;
      applyLoadView();
      if (form) updateCalculatedAmount();
    });
  }

  for (const card of statCards) {
    card.addEventListener('click', () => {
      activeSort = card.dataset.sort;
      activeFilter = 'All';
      applyLoadView();
      document.querySelector('.recent-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  loadList.addEventListener('click', async (event) => {
    const statusButton = event.target.closest('button.status-chip');
    if (!statusButton) return;
    const loadItem = statusButton.closest('.load-item');
    statusButton.disabled = true;
    try {
      const response = await fetch(`/loads/${encodeURIComponent(loadItem.dataset.id)}/status`, {
        method: 'PATCH',
        headers: { 'X-CSRF-Token': document.querySelector('meta[name="csrf-token"]')?.content || '' },
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not update payment status.');
      const statusClass = `status-${result.status.toLowerCase()}`;
      statusButton.classList.remove(...statusOrder.map((status) => `status-${status.toLowerCase()}`));
      statusButton.classList.add(statusClass);
      statusButton.dataset.status = result.status;
      loadItem.dataset.status = result.status;
      statusButton.setAttribute('aria-label', `Payment status ${result.status}. Tap to change`);
      statusButton.childNodes[1].textContent = result.status;
      applyLoadView();
    } catch (error) {
      statusButton.title = error.message;
      showError(error.message);
      errorMessage.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } finally {
      statusButton.disabled = false;
    }
  });

  if (loadSearch) {
    loadSearch.addEventListener('input', () => {
      activeSearch = loadSearch.value.trim().toLocaleLowerCase();
      applyLoadView();
    });
  }

  applyLoadView();
}

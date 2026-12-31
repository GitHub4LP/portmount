class PortApp {
    constructor() {
        this.basePath = this.getBasePath();

        this.ports = new Set();
        this.serviceWorkerStates = new Map();
        this.portStrategies = new Map();

        this.swEnabled = 'serviceWorker' in navigator;
        this.pending = this.initializeApp().catch(error => {
            document.getElementById('templateDisplay').textContent = error.message;
        });
    }

    loadPorts() {
        try {
            const saved = JSON.parse(localStorage.getItem(this.portsKey) ?? '[]');
            if (Array.isArray(saved)) {
                this.ports = new Set(saved.filter(p => Number.isInteger(p) && p > 0 && p <= 65535));
            }
        } catch { }
    }

    savePorts() {
        try {
            localStorage.setItem(this.portsKey, JSON.stringify([...this.ports]));
        } catch { }
    }

    addPortToList(port) {
        this.loadPorts();
        if (port > 0 && port <= 65535 && !this.ports.has(port)) {
            this.ports.add(port);
            this.savePorts();
        }
    }

    removePortFromList(port) {
        this.loadPorts();
        this.ports.delete(port);
        this.savePorts();
    }

    getBasePath() {
        const path = window.location.pathname;
        let dir = path;
        const lastSlash = path.lastIndexOf('/');
        if (lastSlash < path.length - 1) {
            dir = path.substring(0, lastSlash + 1);
        }
        return dir.replace(/\/$/, '');
    }

    async initializeApp() {
        const response = await fetch(this.basePath + '/api/service-info', { cache: 'no-store' });
        if (!response.ok) throw new Error('Cannot load PortMount settings.');
        const { template } = await response.json();
        const local = SwClient.defaultTemplate(this.basePath);
        const platform = template == null ? null : SwClient.normalizeTemplate(template, location.href);
        if (template != null && !platform) throw new Error('The port template must use this origin.');

        const url = new URL(location.href);
        const canSwitch = platform && platform !== local;
        this.builtin = !platform || (canSwitch && url.searchParams.get('builtin') === '1');
        this.urlTemplate = this.builtin ? local : platform;
        const display = document.getElementById('templateDisplay');
        display.textContent = display.title = this.urlTemplate;
        if (canSwitch) {
            const link = document.getElementById('templateSwitch');
            if (this.builtin) url.searchParams.delete('builtin');
            else url.searchParams.set('builtin', '1');
            link.href = url.href;
            link.textContent = this.builtin ? 'Back to platform' : 'Try built-in proxy';
            link.hidden = false;
        }
        document.querySelector('th.col-process').hidden = !this.builtin;
        Object.assign(this, SwClient.preferenceKeys(this.urlTemplate, this.builtin));
        this.transport = this.builtin ? await SwClient.detectTransport(this.basePath) : {};
        window.addEventListener('storage', event => {
            if (event.key === this.portsKey || event.key === this.strategyKey || event.key === null) {
                this.update(() => {
                    this.loadPorts();
                    this.loadPortStrategies();
                });
            }
        });
        this.loadPorts();
        this.loadPortStrategies();
        this.setupPortInput();
        await this.refreshPorts(true);
        if (this.builtin) setInterval(() => { if (!document.hidden) this.update(); }, 5000);
    }

    update(change) {
        this.pending = this.pending.then(change)
            .catch(error => console.error('Cannot update ports:', error))
            .then(() => this.refreshPorts());
        return this.pending;
    }

    directPreference(port, enabled) {
        if (this.builtin) SwClient.directPreference(port, this.generateProxyUrlForPort(port), enabled);
    }

    setupPortInput() {
        const addPortBtn = document.getElementById('addPortBtn');
        const addPortInput = document.getElementById('addPortInput');
        if (!addPortBtn || !addPortInput) return;

        addPortBtn.disabled = false;
        addPortBtn.addEventListener('click', () => {
            addPortBtn.style.display = 'none';
            addPortInput.style.display = 'block';
            addPortInput.focus();
        });

        addPortInput.addEventListener('blur', () => {
            if (!addPortInput.value) {
                addPortInput.style.display = 'none';
                addPortBtn.style.display = 'flex';
            }
        });

        addPortInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') this.update(() => this.addPort());
        });
    }

    generateProxyUrlForPort(port) {
        return this.urlTemplate.replace('{{port}}', port);
    }

    async syncServiceWorkers(initialize) {
        if (!this.swEnabled) return;

        try {
            const registrations = await SwClient.getRegistrations();
            const states = new Map();

            for (const registration of registrations) {
                if (!SwClient.ownsRegistration(registration, location.origin + this.basePath)) continue;

                const scope = new URL(registration.scope).pathname;
                const port = SwClient.portFromScope(scope, this.urlTemplate);
                const worker = registration.active;
                if (!port || !worker) continue;
                const saved = this.getPortStrategy(port);
                const known = this.serviceWorkerStates.get(port);
                if (known?.worker === worker && known.strategy === saved) {
                    states.set(port, known);
                    continue;
                }

                const current = await SwClient.getServiceWorkerConfig(worker);
                if (!current?.strategy) continue;
                // Only a freshly loaded manager can reconcile a changed gateway.
                // Polling and storage events follow the active worker.
                const sameEntry = current.builtin === this.builtin;
                let strategy = sameEntry ? current.strategy : 'none';
                if (initialize) {
                    if (strategy === 'none') strategy = saved;
                    const changed = strategy !== 'none' && (!sameEntry ||
                        Object.entries(this.transport).some(([key, value]) => current[key] !== value));
                    if ((changed || current.strategy !== strategy) && !await this.sendSwConfig(worker, strategy)) continue;
                }
                if (strategy === 'none') continue;
                states.set(port, { worker, strategy });
                // Only a direct built-in visit can create a port outside the manager.
                if (this.builtin && sameEntry && !this.ports.has(port)) {
                    this.addPortToList(port);
                    this.updatePortStrategy(port, strategy);
                }
            }
            this.serviceWorkerStates = states;
        } catch (error) {
            console.error('Cannot sync service workers:', error);
        }
    }

    async sendSwConfig(worker, strategy) {
        return await SwClient.configureServiceWorker(worker, {
            strategy, builtin: this.builtin, ...this.transport
        });
    }

    async configurePort(port, strategy, options) {
        const scope = this.generateProxyUrlForPort(port);
        let worker = this.serviceWorkerStates.get(port)?.worker;
        if (strategy === 'none') {
            if (worker && !await SwClient.unregisterServiceWorker(scope, options)) {
                throw new Error('Service Worker unregister failed');
            }
            this.serviceWorkerStates.delete(port);
            return;
        }
        if (!worker || worker.state === 'redundant' || (strategy === 'root' && worker.scriptURL.endsWith('?basic'))) {
            const script = SwClient.workerScript(this.basePath, strategy);
            worker = (await SwClient.registerServiceWorker(script, scope)).active;
        }
        if (!worker || !await this.sendSwConfig(worker, strategy)) throw new Error('Service Worker configuration failed');
        this.serviceWorkerStates.set(port, { worker, strategy });
    }

    loadPortStrategies() {
        try {
            const saved = JSON.parse(localStorage.getItem(this.strategyKey) ?? '{}');
            this.portStrategies = new Map(Object.entries(saved).map(([k, v]) => [Number(k), v]));
        } catch { }
    }

    savePortStrategies() {
        try {
            const obj = Object.fromEntries(this.portStrategies);
            localStorage.setItem(this.strategyKey, JSON.stringify(obj));
        } catch { }
    }

    getPortStrategy(port) {
        const mode = this.portStrategies.get(port) || 'none';
        return !this.builtin && (mode === 'tunnel' || mode === 'hybrid') ? 'none' : mode;
    }

    updatePortStrategy(port, mode) {
        this.loadPortStrategies();
        this.portStrategies.set(port, mode);
        this.savePortStrategies();
    }

    clearPortStrategy(port) {
        this.loadPortStrategies();
        this.portStrategies.delete(port);
        this.savePortStrategies();
    }

    getPortMode(port) {
        return this.serviceWorkerStates.get(port)?.strategy || 'none';
    }

    async addPort() {
        const portInput = document.getElementById('addPortInput');
        const port = parseInt(portInput.value);
        if (!port || port < 1 || port > 65535) return;

        this.addPortToList(port);
        if (this.swEnabled && !this.serviceWorkerStates.has(port)) {
            const strategy = this.getPortStrategy(port);
            if (strategy === 'none') this.directPreference(port, true);
            else await this.configurePort(port, strategy);
        }

        portInput.value = '';
        portInput.style.display = 'none';
        document.getElementById('addPortBtn').style.display = 'flex';
    }

    stopForwarding(port) {
        return this.update(async () => {
            await this.configurePort(port, 'none', { reload: false });
            this.removePortFromList(port);
            this.clearPortStrategy(port);
            this.directPreference(port, false);
        });
    }

    switchPortMode(port, newMode) {
        return this.update(async () => {
            await this.configurePort(port, newMode);
            this.updatePortStrategy(port, newMode);
            this.directPreference(port, newMode === 'none');
        });
    }

    async refreshPorts(initialize = false) {
        try {
            await this.syncServiceWorkers(initialize);

            const portList = [...this.ports];
            // Local listening status says nothing about an independent platform port.
            if (!this.builtin || portList.length === 0) {
                this.displayPorts([]);
                return;
            }

            const response = await fetch(`${this.basePath}/api/ports/batch`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ports: portList })
            });

            const portInfos = await response.json();
            this.displayPorts(portInfos);
        } catch (error) {
            console.error('Cannot refresh ports:', error);
        }
    }

    displayPorts(ports) {
        const tbody = document.getElementById('portTableBody');
        const emptyState = document.getElementById('emptyState');
        const allPorts = this.mergePortData(ports);

        if (allPorts.length === 0) {
            tbody.innerHTML = '';
            emptyState.style.display = 'block';
            return;
        }

        emptyState.style.display = 'none';

        this.updatePortsIncremental(tbody, allPorts);
    }

    mergePortData(ports) {
        const portMap = new Map(ports.map(p => [p.port, p]));
        return [...this.ports].sort((a, b) => a - b).map(port => ({
            ...portMap.get(port), port, proxy_url: this.generateProxyUrlForPort(port)
        }));
    }

    updatePortsIncremental(tbody, allPorts) {
        const existingRows = new Map();
        tbody.querySelectorAll('tr[data-port]').forEach(row => {
            existingRows.set(parseInt(row.dataset.port), row);
        });

        const newPortsMap = new Map(allPorts.map(p => [p.port, p]));

        existingRows.forEach((row, port) => {
            if (!newPortsMap.has(port)) row.remove();
        });

        allPorts.forEach((portData, index) => {
            const existingRow = existingRows.get(portData.port);

            if (!existingRow) {
                const newRow = this.createPortRowElement(portData);
                if (index === 0) {
                    tbody.prepend(newRow);
                } else {
                    const prevPort = allPorts[index - 1];
                    const prevRow = tbody.querySelector(`tr[data-port="${prevPort.port}"]`);
                    prevRow ? prevRow.after(newRow) : tbody.appendChild(newRow);
                }
            } else {
                this.updatePortRowIfNeeded(existingRow, portData);
            }
        });
    }

    createPortRowElement(portData) {
        const tr = document.createElement('tr');
        tr.dataset.port = portData.port;
        tr.innerHTML = this.renderPortRowContent(portData);
        return tr;
    }

    renderPortRowContent(port) {
        const isListening = port.is_listening;
        const processInfo = this.formatProcessInfo(port);
        const proxyUrl = this.escapeHtml(port.proxy_url);
        const swModeSelect = this.renderProxyModeSelect(port);

        return `
            <td class="col-port">
                <div class="port-cell-content">
                    <span>
                        ${this.builtin ? `<span class="status-dot ${isListening ? 'active' : ''}"></span>` : ''}
                        ${port.port}
                    </span>
                    <button class="action-btn" title="Stop Forwarding" onclick="app.stopForwarding(${port.port})">×</button>
                </div>
            </td>
            <td class="col-address">
                <a href="${location.origin}${proxyUrl}" target="_blank" class="address-link">${proxyUrl}</a>
            </td>
            <td class="col-proxy-mode">
                ${swModeSelect}
            </td>
            <td class="col-process" ${this.builtin ? '' : 'hidden'}>
                <span class="process-info">${this.escapeHtml(processInfo)}</span>
            </td>
        `;
    }

    renderProxyModeSelect(port) {
        if (!this.swEnabled || !port.proxy_url) return '';

        const currentMode = this.getPortMode(port.port);

        return `
            <select class="proxy-mode-select" onchange="app.switchPortMode(${port.port}, this.value)">
                <option value="none" ${currentMode === 'none' ? 'selected' : ''}>None</option>
                <option value="subpath" ${currentMode === 'subpath' ? 'selected' : ''}>Subpath</option>
                ${this.builtin ? `<option value="tunnel" ${currentMode === 'tunnel' ? 'selected' : ''}>Tunnel</option>
                <option value="hybrid" ${currentMode === 'hybrid' ? 'selected' : ''}>Hybrid</option>` : ''}
                <option value="root" ${currentMode === 'root' ? 'selected' : ''}>Root path (experimental)</option>
            </select>
        `;
    }

    updatePortRowIfNeeded(row, newData) {
        const statusDot = row.querySelector('.status-dot');
        if (statusDot) {
            statusDot.classList.toggle('active', newData.is_listening);
        }

        const select = row.querySelector('.proxy-mode-select');
        const mode = this.getPortMode(newData.port);
        if (select && select.value !== mode) select.value = mode;

        const processCell = row.querySelector('.col-process .process-info');
        if (processCell) {
            const newProcessInfo = this.formatProcessInfo(newData);
            if (processCell.textContent !== newProcessInfo) {
                processCell.textContent = newProcessInfo;
            }
        }
    }

    formatProcessInfo(port) {
        if (!port.is_listening) return '';
        const pid = port.process_pid || '';
        const cmd = port.process_cmdline || port.process_name;
        if (!cmd) return 'Listening';
        return pid ? `(${pid}) ${cmd}` : cmd;
    }

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }
}

const app = new PortApp();
window.app = app;

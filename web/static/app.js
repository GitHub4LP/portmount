class PortApp {
    constructor() {
        this.basePath = this.getBasePath();

        this.ports = new Set();
        this.loadPorts();

        this.serviceWorkerStates = new Map();
        this.portStrategies = new Map();
        this.swConfiguredPorts = new Set();
        this.deletingPorts = new Set();

        this.proxyDecodeDepth = 0;
        this.slashExtraDecoding = false;

        this.wsFallback = false;

        this.servicePort = null;

        this.urlTemplate = null;
        this.hasProxySupport = false;
        this.templateRegex = null;

        // Manual templates override the detected mount.
        this.manualProxyTemplate = this.loadManualTemplate();
        this.templateSource = 'auto'; // 'auto' | 'manual'

        this.loadPortStrategies();
        this.initServiceWorkerSupport();
        this.setupTemplateBar();
        this.initializeApp();

        setInterval(() => this.refreshPorts(), 5000);
    }

    loadPorts() {
        try {
            const saved = localStorage.getItem('forwarded_ports');
            if (saved) {
                const arr = JSON.parse(saved);
                this.ports = new Set(arr.filter(p => Number.isInteger(p) && p > 0 && p <= 65535));
            }
        } catch { }
    }

    savePorts() {
        try {
            localStorage.setItem('forwarded_ports', JSON.stringify([...this.ports]));
        } catch { }
    }

    addPortToList(port) {
        if (port > 0 && port <= 65535) {
            this.ports.add(port);
            this.savePorts();
        }
    }

    removePortFromList(port) {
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

    getDetectionBase() {
        if (this.templateSource === 'manual' && this.servicePort) {
            const templatePath = SwClient.extractTemplatePath(this.urlTemplate);
            return templatePath.replace('{{port}}', this.servicePort).replace(/\/$/, '');
        }
        return this.basePath;
    }

    loadManualTemplate() {
        try {
            return localStorage.getItem('manual_proxy_template') || null;
        } catch { return null; }
    }

    saveManualTemplate(template) {
        try {
            if (template) {
                localStorage.setItem('manual_proxy_template', template);
            } else {
                localStorage.removeItem('manual_proxy_template');
            }
        } catch { }
        this.manualProxyTemplate = template || null;
    }

    async setProxyTemplate(template) {
        if (template && !template.includes('{{port}}')) {
            console.warn('[Template] Must contain {{port}}');
            return false;
        }
        this.saveManualTemplate(template);
        await this.loadUrlTemplate();
        // Encoding and upgrade support can vary by template.
        if (this.hasProxySupport) {
            await this.detectTransport();
            this.serviceWorkerStates.forEach((swState, port) => {
                if (swState.registration?.active) {
                    const strategy = this.getPortStrategy(port);
                    if (strategy !== 'none') {
                        this.sendSwConfig(swState.registration.active, strategy);
                    }
                }
            });
        }
        await this.refreshPorts();
        return true;
    }

    async initializeApp() {
        await this.loadUrlTemplate();
        try {
            const resp = await fetch(`${this.basePath}/api/service-info`);
            const info = await resp.json();
            this.servicePort = info.port;
        } catch (e) {
            console.error('Cannot read service info:', e);
        }
        if (this.hasProxySupport) {
            await this.detectTransport();
        }
        this.setupPortInput();
        await this.syncServiceWorkers();
        await this.refreshPorts();
    }

    async loadUrlTemplate() {
        if (this.manualProxyTemplate) {
            this.urlTemplate = this.manualProxyTemplate;
            this.templateSource = 'manual';
        } else {
            this.urlTemplate = this.basePath + '/proxy/{{port}}/';
            this.templateSource = 'auto';
        }

        if (this.urlTemplate) {
            this.templateRegex = SwClient.compileTemplateRegex(this.urlTemplate);
        } else {
            this.templateRegex = null;
        }
        this.updateSwEnabled();
        this.renderTemplateBar();
    }

    updateSwEnabled() {
        this.hasProxySupport = !!this.urlTemplate;
        const hasSubpath = this.urlTemplate ? SwClient.hasSubpath(this.urlTemplate) : false;
        this.swEnabled = this.swSupported && hasSubpath;
    }

    async detectTransport() {
        const config = await SwClient.detectTransport(this.getDetectionBase(), this.urlTemplate);
        this.proxyDecodeDepth = config.decodeDepth;
        this.slashExtraDecoding = config.slashExtraDecoding;
        this.wsFallback = config.wsFallback;
    }

    initServiceWorkerSupport() {
        this.swSupported = 'serviceWorker' in navigator;
        this.swEnabled = false;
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
            if (e.key === 'Enter') this.addPort();
        });
    }

    renderTemplateBar() {
        const bar = document.getElementById('templateBar');
        if (!bar) return;

        const display = document.getElementById('templateDisplay');
        const badge = document.getElementById('templateBadge');
        const editBtn = document.getElementById('templateEditBtn');
        if (!display || !badge || !editBtn) return;

        if (this.urlTemplate) {
            display.textContent = this.urlTemplate;
            display.style.display = 'inline';
            editBtn.style.display = 'inline-block';
        } else {
            display.textContent = 'No proxy detected';
            display.style.display = 'inline';
            editBtn.style.display = 'inline-block';
        }

        badge.textContent = this.templateSource === 'manual' ? 'Manual' : 'Auto';
        badge.classList.toggle('manual', this.templateSource === 'manual');
    }

    setupTemplateBar() {
        const editBtn = document.getElementById('templateEditBtn');
        const editArea = document.getElementById('templateEditArea');
        const editInput = document.getElementById('templateInput');
        const saveBtn = document.getElementById('templateSaveBtn');
        const cancelBtn = document.getElementById('templateCancelBtn');
        const clearBtn = document.getElementById('templateClearBtn');
        if (!editBtn || !editInput) return;

        editBtn.addEventListener('click', () => {
            editInput.value = this.manualProxyTemplate || this.urlTemplate || '';
            editBtn.style.display = 'none';
            editArea.style.display = 'flex';
            editInput.focus();
        });

        const closeEdit = () => {
            editArea.style.display = 'none';
            editBtn.style.display = 'inline-block';
        };

        saveBtn?.addEventListener('click', () => {
            const val = editInput.value.trim();
            if (val && !val.includes('{{port}}')) {
                editInput.style.borderColor = '#f44336';
                return;
            }
            editInput.style.borderColor = '';
            this.setProxyTemplate(val || null);
            closeEdit();
        });

        cancelBtn?.addEventListener('click', closeEdit);

        clearBtn?.addEventListener('click', () => {
            this.setProxyTemplate(null);
            closeEdit();
        });

        editInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') saveBtn?.click();
            if (e.key === 'Escape') closeEdit();
        });
    }

    generateProxyUrlForPort(port) {
        return SwClient.generateProxyUrl(this.urlTemplate, port);
    }

    getAbsoluteUrl(url) {
        if (url.startsWith('/')) {
            return window.location.protocol + '//' + window.location.host + url;
        }
        return url;
    }

    extractPortFromScope(scope) {
        if (!this.templateRegex) return null;
        const normalizedScope = SwClient.normalizeUrl(scope);
        const match = normalizedScope.match(this.templateRegex);
        return (match && match[1]) ? parseInt(match[1]) : null;
    }

    async syncServiceWorkers() {
        if (!('serviceWorker' in navigator) || !this.hasProxySupport) return;

        try {
            const registrations = await SwClient.getRegistrations();
            const foundPorts = new Set();

            for (const registration of registrations) {
                const scriptURL = registration.active?.scriptURL ||
                    registration.waiting?.scriptURL ||
                    registration.installing?.scriptURL || '';

                if (!SwClient.isToolkitWorker(location.origin + this.basePath, scriptURL)) continue;

                const port = this.extractPortFromScope(registration.scope);
                if (port && !this.deletingPorts.has(port)) {
                    foundPorts.add(port);

                    this.addPortToList(port);

                    const state = registration.active ? 'active' :
                        registration.waiting ? 'waiting' :
                            registration.installing ? 'installing' : 'unknown';

                    this.serviceWorkerStates.set(port, {
                        registered: true,
                        loading: this.serviceWorkerStates.get(port)?.loading || false,
                        scope: SwClient.normalizeUrl(registration.scope),
                        registration: registration,
                        state: state
                    });

                    // A direct visit can register a worker before the manager stores a mode.
                    if (registration.active && !this.serviceWorkerStates.get(port).loading && !this.swConfiguredPorts.has(port)) {
                        const savedStrategy = this.getPortStrategy(port);
                        if (savedStrategy === 'none') {
                            if (await this.getPortMode(port) === 'none') continue;
                            this.savePortStrategies();
                        } else if (!await this.sendSwConfig(registration.active, savedStrategy)) {
                            continue;
                        }
                        this.swConfiguredPorts.add(port);
                    }
                }
            }

            for (const port of this.serviceWorkerStates.keys()) {
                if (!foundPorts.has(port)) {
                    this.serviceWorkerStates.delete(port);
                    this.swConfiguredPorts.delete(port);
                }
            }
        } catch (error) {
            console.error('Cannot sync service workers:', error);
        }
    }

    async sendSwConfig(worker, strategy) {
        return await SwClient.configureServiceWorker(worker, {
            strategy: strategy,
            decodeDepth: this.proxyDecodeDepth,
            slashExtraDecoding: this.slashExtraDecoding,
            urlTemplate: this.urlTemplate,
            wsFallback: this.wsFallback || false
        });
    }

    async registerPortServiceWorker(port, strategy) {
        if (!this.swEnabled) return;

        const proxyUrl = this.generateProxyUrlForPort(port);
        if (!proxyUrl) return;

        let scope = proxyUrl;
        if (!scope.endsWith('/')) scope += '/';

        const swScriptPath = SwClient.workerScript(this.basePath, strategy);

        try {
            const registration = await SwClient.registerServiceWorker(swScriptPath, scope);

            this.serviceWorkerStates.set(port, {
                registered: true,
                loading: this.serviceWorkerStates.get(port)?.loading || false,
                scope: scope,
                registration: registration,
                state: 'active'
            });
        } catch (error) {
            console.error(`Registration failed on port ${port}:`, error);
            throw error;
        }
    }

    async unregisterServiceWorker(scope) {
        return await SwClient.unregisterServiceWorker(scope);
    }

    loadPortStrategies() {
        try {
            const saved = localStorage.getItem('port_strategies');
            if (saved) {
                const parsed = JSON.parse(saved);
                this.portStrategies = new Map(Object.entries(parsed).map(([k, v]) => [parseInt(k), v]));
            }
        } catch { }
    }

    savePortStrategies() {
        try {
            const obj = Object.fromEntries(this.portStrategies);
            localStorage.setItem('port_strategies', JSON.stringify(obj));
        } catch { }
    }

    getPortStrategy(port) {
        return this.portStrategies.get(port) || 'none';
    }

    updatePortStrategy(port, mode) {
        this.portStrategies.set(port, mode);
        this.savePortStrategies();
    }

    clearPortStrategy(port) {
        this.portStrategies.delete(port);
        this.savePortStrategies();
    }

    async getPortMode(port) {
        const swState = this.serviceWorkerStates.get(port);
        if (!swState || !swState.registered || !swState.registration?.active) {
            return 'none';
        }

        const config = await SwClient.getServiceWorkerConfig(swState.registration.active);
        if (config && config.strategy) {
            if (config.strategy !== 'none') {
                this.portStrategies.set(port, config.strategy);
            }
            return config.strategy;
        }

        return this.getPortStrategy(port);
    }

    getPortModeSync(port) {
        const swState = this.serviceWorkerStates.get(port);
        if (!swState || !swState.registered) return 'none';
        return this.getPortStrategy(port);
    }

    async addPort() {
        const portInput = document.getElementById('addPortInput');
        const port = parseInt(portInput.value);
        if (!port || port < 1 || port > 65535) return;

        try {
            this.addPortToList(port);
            if (this.swEnabled && !this.serviceWorkerStates.has(port)) {
                const strategy = this.getPortStrategy(port);
                if (strategy === 'none') SwClient.directPreference(port, this.generateProxyUrlForPort(port), true);
                else await this.registerPortServiceWorker(port, strategy);
            }

            portInput.value = '';
            portInput.style.display = 'none';
            document.getElementById('addPortBtn').style.display = 'flex';

            await this.refreshPorts();
        } catch (error) {
            console.error('Cannot add port:', error);
        }
    }

    async stopForwarding(port) {

        this.deletingPorts.add(port);
        const swState = this.serviceWorkerStates.get(port);
        try {
            if (swState?.scope && !await this.unregisterServiceWorker(swState.scope)) {
                throw new Error('Service Worker unregister failed');
            }
            this.removePortFromList(port);
            this.clearPortStrategy(port);
            const scope = swState?.scope || this.generateProxyUrlForPort(port);
            if (scope) SwClient.directPreference(port, scope, false);
            this.serviceWorkerStates.delete(port);
            this.swConfiguredPorts.delete(port);
        } catch (error) {
            console.error(`Cannot stop forwarding port ${port}:`, error);
        } finally {
            this.deletingPorts.delete(port);
            await this.refreshPorts();
        }
    }

    async switchPortMode(port, newMode) {
        const currentMode = await this.getPortMode(port);
        if (currentMode === newMode) return;

        this.setLoadingState(port, true);

        try {
            this.swConfiguredPorts.delete(port);

            if (newMode === 'none') {
                const swState = this.serviceWorkerStates.get(port);
                if (swState?.scope && !await this.unregisterServiceWorker(swState.scope)) {
                    throw new Error('Service Worker unregister failed');
                }
                SwClient.directPreference(port, swState?.scope || this.generateProxyUrlForPort(port), true);
                this.updatePortStrategy(port, 'none');
                this.serviceWorkerStates.delete(port);
                this.swConfiguredPorts.delete(port);
            } else {
                let swState = this.serviceWorkerStates.get(port);
                const upgrade = newMode === 'root' && swState?.registration?.active?.scriptURL.endsWith('?basic');
                if (!swState?.registered || upgrade) {
                    await this.registerPortServiceWorker(port, newMode);
                    swState = this.serviceWorkerStates.get(port);
                }

                if (!swState?.registration?.active || !await this.sendSwConfig(swState.registration.active, newMode)) {
                    throw new Error('Service Worker configuration failed');
                }
                this.updatePortStrategy(port, newMode);
                SwClient.directPreference(port, swState.scope, false);
                this.swConfiguredPorts.add(port);
            }
        } catch (error) {
            console.error(`Cannot change mode on port ${port}:`, error);
        } finally {
            this.setLoadingState(port, false);
            this.refreshPorts();
        }
    }

    setLoadingState(port, loading) {
        const currentState = this.serviceWorkerStates.get(port) || {};
        this.serviceWorkerStates.set(port, { ...currentState, loading: loading });
    }

    async refreshPorts() {
        try {
            await this.syncServiceWorkers();

            const portList = [...this.ports];
            if (portList.length === 0) {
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

        const activeElement = document.activeElement;
        const isInteracting = activeElement && tbody.contains(activeElement) &&
            ['SELECT', 'BUTTON', 'INPUT'].includes(activeElement.tagName);

        if (isInteracting) return;

        this.updatePortsIncremental(tbody, allPorts);
    }

    mergePortData(ports) {
        const portMap = new Map(ports.map(p => [p.port, p]));

        for (const port of this.ports) {
            if (!portMap.has(port)) {
                portMap.set(port, {
                    port: port,
                    is_listening: false,
                    process_name: null,
                    process_pid: null,
                    process_cmdline: null,
                });
            }
        }

        const generatedUrl = (p) => this.generateProxyUrlForPort(p);

        return Array.from(portMap.values())
            .map(p => ({
                ...p,
                proxy_url: generatedUrl(p.port) || p.proxy_url || '',
                has_service_worker: this.serviceWorkerStates.has(p.port),
                sw_state: this.serviceWorkerStates.get(p.port)?.state
            }))
            .sort((a, b) => a.port - b.port);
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
        const proxyUrl = port.proxy_url || '';
        const absoluteUrl = proxyUrl ? this.getAbsoluteUrl(proxyUrl) : '#';
        const swModeSelect = this.renderProxyModeSelect(port);

        return `
            <td class="col-port">
                <div class="port-cell-content">
                    <span>
                        <span class="status-dot ${isListening ? 'active' : ''}"></span>
                        ${port.port}
                    </span>
                    <button class="action-btn" title="Stop Forwarding" onclick="app.stopForwarding(${port.port})">×</button>
                </div>
            </td>
            <td class="col-address">
                ${proxyUrl ? `<a href="${absoluteUrl}" target="_blank" class="address-link">${proxyUrl}</a>` : ''}
            </td>
            <td class="col-proxy-mode">
                ${swModeSelect}
            </td>
            <td class="col-process">
                <span class="process-info">${this.escapeHtml(processInfo)}</span>
            </td>
        `;
    }

    renderProxyModeSelect(port) {
        if (!this.swEnabled || !port.proxy_url) return '';

        const currentMode = this.getPortModeSync(port.port);
        const swState = this.serviceWorkerStates.get(port.port) || { loading: false };

        if (swState.loading) {
            return '<span class="process-info">Updating...</span>';
        }

        return `
            <select class="proxy-mode-select" onchange="app.switchPortMode(${port.port}, this.value)">
                <option value="none" ${currentMode === 'none' ? 'selected' : ''}>None</option>
                <option value="subpath" ${currentMode === 'subpath' ? 'selected' : ''}>Subpath</option>
                <option value="tunnel" ${currentMode === 'tunnel' ? 'selected' : ''}>Tunnel</option>
                <option value="hybrid" ${currentMode === 'hybrid' ? 'selected' : ''}>Hybrid</option>
                <option value="root" ${currentMode === 'root' ? 'selected' : ''}>Root path (experimental)</option>
            </select>
        `;
    }

    updatePortRowIfNeeded(row, newData) {
        const statusDot = row.querySelector('.status-dot');
        if (statusDot) {
            statusDot.classList.toggle('active', newData.is_listening);
        }

        const addressCell = row.querySelector('.col-address');
        if (addressCell) {
            const proxyUrl = newData.proxy_url || '';
            const absoluteUrl = proxyUrl ? this.getAbsoluteUrl(proxyUrl) : '#';
            const newHtml = proxyUrl ? `<a href="${absoluteUrl}" target="_blank" class="address-link">${proxyUrl}</a>` : '';
            if (addressCell.innerHTML.trim() !== newHtml) {
                addressCell.innerHTML = newHtml;
            }
        }

        // Leave an open menu untouched during refresh.
        const proxyModeCell = row.querySelector('.col-proxy-mode');
        const proxyModeSelect = proxyModeCell?.querySelector('select');
        if (proxyModeCell && document.activeElement !== proxyModeSelect) {
            const newModeHtml = this.renderProxyModeSelect(newData);
            if (proxyModeCell.innerHTML.trim() !== newModeHtml.trim()) {
                proxyModeCell.innerHTML = newModeHtml;
            }
        }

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

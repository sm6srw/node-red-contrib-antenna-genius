const Net = require("net");
const Dgram = require("dgram");
const { PromiseSocket } = require("./PromiseSocket");
const EventEmitter = require("events");
const Utils = require("./GeniusUtils");
const { GeniusV4Protocol, parseInfo, parsePort, parseAntennaList, parseBandList } = require("./GeniusV4Protocol");
const { log } = require("console");

class UpdatesEventEmitter extends EventEmitter {}

module.exports = (RED) => {
    class AntennaGeniusServerNode {
        constructor(n) {
            RED.nodes.createNode(this, n);
            this.host = n.host;
            this.port = n.port;
            this.disabledColor = n.disabledColor;
            this.activeColor = n.activeColor;
            this.selectedColor = n.selectedColor;
            this.autoConnect = n.autoConnect || false;
            this.autoDiscover = n.autoDiscover || false;
            this._discovery = null;

            this.status = {};
            this.info = {};
            this.antennas = [];
            this.bands = [];
            this.interval = null;
            this.timer = null;
            this.refresh = -1;
            this.apiVersion = null;
            this._v4 = null;
            this._v4DataHandler = null;
            this._v3DataHandler = null;

            this.updatesEventEmitter = new UpdatesEventEmitter();
            this.updatesEventEmitter.setMaxListeners(0);

            this.client = new Net.Socket();
            this.connected = false;

            this.client.on("close", () => {
                this.log("TCP connection disconnected with the server.");
                clearInterval(this.interval);
                clearTimeout(this.timer);
                this.connected = false;

                if (this._v4DataHandler) {
                    this.client.removeListener("data", this._v4DataHandler);
                    this._v4DataHandler = null;
                }
                this._v4 = null;
                this._removeV3Handler();

                if (this.updatesEventEmitter.listenerCount("closed") == 0) {
                    this.log(
                        "Stop retrying. No nodes are refering this connection anymore."
                    );
                    return;
                }

                if (this.autoConnect) {
                    this.log(
                        "TCP connection failed with the server. Will try to reconnect in 5 seconds"
                    );
                    this.timer = setTimeout(() => {
                        this.log("Reconnecting...");
                        this.connect();
                    }, 5000);
                    this.updatesEventEmitter.emit("closed");
                }
            });

            this.client.on("connect", async () => {
                this.log("TCP connection established with the server.");
                this.connected = true;

                // Detect API version from prologue banner.
                // V4 devices immediately send "V4.x.x AG\r\n" upon connection.
                // V3 devices send nothing and wait for commands.
                const banner = await new Promise((resolve) => {
                    let timer;
                    const handler = (data) => {
                        clearTimeout(timer);
                        resolve(data.toString());
                    };
                    timer = setTimeout(() => {
                        this.client.removeListener("data", handler);
                        resolve(null);
                    }, 300);
                    this.client.once("data", handler);
                });

                try {
                    if (banner && /^V4/.test(banner)) {
                        this.apiVersion = 4;
                        this.log("Detected V4 device from banner: " + banner);
                        await this._connectV4();
                    } else {
                        this.apiVersion = 3;
                        this.log("Assuming V3 device as no V4 banner was detected.");
                        await this._connectV3();
                    }
                } catch (err) {
                    this.warn("Connection setup failed: " + err.message);
                }
            });

            this.client.on("error", (err) => {
                this.warn(err);
            });

            this.on("close", (done) => {
                clearInterval(this.interval);
                clearTimeout(this.timer);
                this.autoConnect = false;
                this.connected = false;
                this._stopDiscovery();
                if (this._v4DataHandler) {
                    this.client.removeListener("data", this._v4DataHandler);
                    this._v4DataHandler = null;
                }
                this._v4 = null;
                this._removeV3Handler();
                this.client.end();
                this.forceUpdate();
                done();
            });
        }

        _removeV3Handler() {
            if (this._v3DataHandler) {
                this.client.removeListener("data", this._v3DataHandler);
                this._v3DataHandler = null;
            }
        }

        async _connectV3() {
            const promiseClient = new PromiseSocket(this.client);

            let command = Utils.encode(0, 0, 401, 0, "");
            await promiseClient.write(command);
            let packet = await promiseClient.read();
            this.status = Utils.decode(packet);

            command = Utils.encode(0, 0, 24, 0, "");
            await promiseClient.write(command);
            packet = await promiseClient.read();
            this.info = Utils.decode(packet);

            let numAntennas = 8 * this.status.stackReach;
            const antennas = [];
            for (let index = 1; index <= numAntennas; ++index) {
                let command = Utils.encode(0, 0, 412, 0, index.toString());
                await promiseClient.write(command);
                let packet = await promiseClient.read();
                let data = Utils.decode(packet);
                antennas.push(data);
            }
            this.antennas = antennas;
            this.updatesEventEmitter.emit("antennas");

            const bands = [];
            for (let index = 0; index < 16; ++index) {
                let command = Utils.encode(0, 0, 82, 0, index.toString());
                await promiseClient.write(command);
                let packet = await promiseClient.read();
                let data = Utils.decode(packet);
                bands.push(data);
            }
            this.bands = bands;
            this.updatesEventEmitter.emit("bands");

            this._v3DataHandler = (packet) => {
                let decoded = Utils.decode(packet);
                if (decoded.command == 401) {
                    this.status = {
                        ...this.status,
                        ...Utils.decode(packet),
                    };
                    this.refresh = (this.refresh + 1) % 1500;
                    this.updatesEventEmitter.emit(
                        "status",
                        this.refresh == 0
                    );
                }
            };
            this.client.on("data", this._v3DataHandler);

            this.interval = setInterval(() => {
                let command = Utils.encode(0, 0, 401, 0, "");
                this.client.write(command);
            }, 400);

            this.forceUpdate();
            this.updatesEventEmitter.emit("connected");
        }

        async _connectV4() {
            const v4 = new GeniusV4Protocol(this.client);
            this._v4 = v4;

            const dataHandler = (chunk) => v4.handleData(chunk);
            this._v4DataHandler = dataHandler;
            this.client.on("data", dataHandler);

            const infoMsg = await v4.sendCommand("info get");
            this.info = parseInfo(infoMsg);
            this.log("Retrieved info from V4 device: " + infoMsg);

            const port1Msg = await v4.sendCommand("port get 1");
            this.log("Retrieved port 1 info from V4 device: " + port1Msg);
            const port2Msg = await v4.sendCommand("port get 2");
            this.log("Retrieved port 2 info from V4 device: " + port2Msg);
            const port1 = parsePort(port1Msg);
            const port2 = parsePort(port2Msg);
            this.status = {
                portA_band: port1.band,
                portA_antenna: port1.rxant,
                portA_tx: port1.tx,
                portA_inhibit: port1.inhibit,
                portB_band: port2.band,
                portB_antenna: port2.rxant,
                portB_tx: port2.tx,
                portB_inhibit: port2.inhibit,
                stackReach: Math.ceil(this.info.antennas / 8),
            };

            const antennaLines = await v4.sendCommandMulti("antenna list");        
            this.antennas = parseAntennaList(antennaLines); 
            this.updatesEventEmitter.emit("antennas");
            this.log("Retrieved antenna list from V4 device: " + antennaLines.join("\n"));
            const bandLines = await v4.sendCommandMulti("band list");
            this.bands = parseBandList(bandLines);
            this.updatesEventEmitter.emit("bands");
            this.log("Retrieved band list from V4 device: " + bandLines.join("\n"));    

            // Register before subscribing: the device pushes status lines immediately
            // and newer firmware may not send an R reply for "sub".
            v4.onStatus((msg) => {
                this.log("Received status message from V4 device: " + msg);
                if (msg.startsWith("port ")) {
                    const portData = parsePort(msg);
                    if (portData.portNum === 1) {
                        this.status.portA_band = portData.band;
                        this.status.portA_antenna = portData.rxant;
                        this.status.portA_tx = portData.tx;
                        this.status.portA_inhibit = portData.inhibit;
                    } else if (portData.portNum === 2) {
                        this.status.portB_band = portData.band;
                        this.status.portB_antenna = portData.rxant;
                        this.status.portB_tx = portData.tx;
                        this.status.portB_inhibit = portData.inhibit;
                    }
                    this.refresh = (this.refresh + 1) % 1500;
                    this.updatesEventEmitter.emit("status", this.refresh === 0);
                } else if (msg === "antenna reload") {
                    this._reloadV4Antennas();
                }
            });

            try {
                await v4.sendCommand("sub port all", 1000);
                this.log("Sent subscription command to V4 device for all ports.");
            } catch (err) {
                if (err.code !== "ETIMEDOUT") {
                    throw err;
                }
                this.log("No reply to subscription command (continuing): " + err.message);
            }

            // Needed to receive "antenna reload" when antennas are renamed or reconfigured.
            // Not essential, so a failure must not prevent the connection.
            try {
                await v4.sendCommand("sub antenna", 1000);
                this.log("Sent subscription command to V4 device for antenna changes.");
            } catch (err) {
                this.log("Antenna change subscription not confirmed (continuing): " + err.message);
            }

            if (this._v4 !== v4 || !this.connected) return;

            this.log("V4 device connected, emitting connected event.");
            this.updatesEventEmitter.emit("connected");
            this.log("Emitting initial status to consumer nodes.");
            // Emit initial status so consumer nodes produce output immediately.
            // In v3 the poll interval does this; in v4 we only get push updates
            // when something changes, so we trigger it manually here.
            this.refresh = 0;
            this.updatesEventEmitter.emit("status", true);
            this.log("Initial status emitted.");
        }

        async _reloadV4Antennas() {
            if (!this._v4) return;
            try {
                const antennaLines = await this._v4.sendCommandMulti("antenna list");
                this.antennas = parseAntennaList(antennaLines);
                this.updatesEventEmitter.emit("antennas");
            } catch (err) {
                this.warn("Failed to reload antennas: " + err.message);
            }
        }

        activate(topic) {
            if (typeof topic !== "string") {
                this.warn("Invalid activation topic.");
                return false;
            }

            const match = /^([1-9][0-9]*);(0|[1-9][0-9]*)$/.exec(topic);
            if (!match) {
                this.warn("Invalid activation topic.");
                return false;
            }

            const port = Number(match[1]);
            const antenna = Number(match[2]);
            if (!Number.isSafeInteger(port) || !Number.isSafeInteger(antenna)) {
                this.warn("Invalid activation topic.");
                return false;
            }

            const maxPort = this.apiVersion === 4
                ? (this.info.ports || 2)
                : 2;
            const maxAntenna = this.apiVersion === 4
                ? (this.info.antennas || 8)
                : (this.status.stackReach ? this.status.stackReach * 8 : 8);

            if (port < 1 || port > maxPort || antenna > maxAntenna) {
                this.warn("Activation topic is outside the device ranges.");
                return false;
            }

            if (this.apiVersion === 4 && this._v4) {
                this._v4
                    .sendCommand(`port set ${port} rxant=${antenna} txant=${antenna}`)
                    .catch((err) => this.warn("Failed to activate antenna: " + err.message));
            } else {
                const command = Utils.encode(0, 0, 415, 0, topic);
                this.client.write(command);
            }
            return true;
        }

        connect() {
            if (this.autoConnect && !this.connected && !this.client.connecting && !this._discovery) {
                if (this.autoDiscover) {
                    this._startDiscovery();
                } else {
                    this.client.connect(this.port, this.host);
                }
            }
        }

        _startDiscovery() {
            const socket = Dgram.createSocket({ type: "udp4", reuseAddr: true });
            const discovery = { socket, bound: false, stopped: false };
            this._discovery = discovery;

            socket.on("listening", () => {
                discovery.bound = true;
                if (discovery.stopped) socket.close();
            });
            socket.on("message", (message) => {
                if (discovery.stopped) return;
                const fields = message.toString("utf8").replace(/\0+$/, "").trim().split(/\s+/);
                if (fields.shift() !== "AG") return;
                const properties = {};
                for (const field of fields) {
                    const separator = field.indexOf("=");
                    if (separator > 0) properties[field.slice(0, separator)] = field.slice(separator + 1);
                }
                const port = Number(properties.port);
                if (Net.isIPv4(properties.ip) !== true ||
                    !/^\d+$/.test(properties.port || "") ||
                    !Number.isInteger(port) || port < 1 || port > 65535) return;

                this._stopDiscovery();
                this.log(`Discovered Antenna Genius at ${properties.ip}:${port}.`);
                this.client.connect(port, properties.ip);
            });
            socket.on("error", (err) => {
                if (discovery.stopped) return;
                this._stopDiscovery();
                this.warn("Antenna Genius discovery failed: " + err.message);
                if (this.autoConnect && this.updatesEventEmitter.listenerCount("closed") > 0) {
                    this.timer = setTimeout(() => this.connect(), 5000);
                }
            });
            this.log("Listening for Antenna Genius discovery broadcasts on UDP port 9007.");
            socket.bind(9007);
        }

        _stopDiscovery() {
            const discovery = this._discovery;
            if (!discovery) return;
            this._discovery = null;
            discovery.stopped = true;
            if (discovery.bound) discovery.socket.close();
        }

        forceUpdate() {
            this.refresh = -1;
        }

        // V3 re-emits on the next poll, but V4 only pushes on change,
        // so emit the current status right away.
        resendStatus() {
            this.forceUpdate();
            if (
                this.connected &&
                this.status &&
                this.status.portA_band !== undefined &&
                this.antennas.length > 0
            ) {
                this.refresh = 0;
                this.updatesEventEmitter.emit("status", true);
            }
        }
    }

    RED.nodes.registerType("antenna-genius-server", AntennaGeniusServerNode);
};

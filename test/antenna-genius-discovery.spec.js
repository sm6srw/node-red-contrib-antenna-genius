const Dgram = require("dgram");
const EventEmitter = require("events");
const helper = require("node-red-node-test-helper");
const serverNode = require("../antenna-genius-server.js");
const testServer = require("./GeniusTestServerV4.js");
const createSocket = Dgram.createSocket;

describe("Antenna Genius discovery", () => {
    let sockets;
    let node;

    beforeEach(async () => {
        sockets = [];
        jest.spyOn(Dgram, "createSocket").mockImplementation(() => {
            const socket = new EventEmitter();
            socket.bind = jest.fn();
            socket.close = jest.fn();
            sockets.push(socket);
            return socket;
        });
        await helper.load(serverNode, [{
            id: "n1",
            type: "antenna-genius-server",
            host: "manual.example",
            port: 9007,
            autoConnect: true,
            autoDiscover: true,
        }]);
        node = helper.getNode("n1");
        jest.spyOn(node.client, "connect").mockReturnValue(node.client);
    });

    afterEach(async () => {
        await helper.unload();
        jest.restoreAllMocks();
    });

    it("ignores invalid broadcasts and connects to the first advertised address and port", () => {
        node.connect();
        node.connect();
        expect(Dgram.createSocket).toHaveBeenCalledTimes(1);
        expect(Dgram.createSocket).toHaveBeenCalledWith({ type: "udp4", reuseAddr: true });
        const socket = sockets[0];
        expect(socket.bind).toHaveBeenCalledWith(9007);
        socket.emit("listening");
        for (const packet of [
            "PG ip=127.0.0.1 port=9007",
            "AG ip=bad port=9007",
            "AG ip=127.0.0.1 port=65536",
            "AG ip=127.0.0.1 port=9007garbage",
            "AG ip=127.0.0.1",
        ]) socket.emit("message", Buffer.from(packet));
        expect(node.client.connect).not.toHaveBeenCalled();

        socket.emit("message", Buffer.from("AG ip=127.0.0.1 port=12345 v=4.0.22 serial=ABC\0"));
        socket.emit("message", Buffer.from("AG ip=127.0.0.2 port=9007"));
        expect(node.client.connect).toHaveBeenCalledTimes(1);
        expect(node.client.connect).toHaveBeenCalledWith(12345, "127.0.0.1");
        expect(socket.close).toHaveBeenCalledTimes(1);
    });

    it("rediscovers after a disconnect instead of reusing the old address", () => {
        node.updatesEventEmitter.on("closed", () => {});
        node.connect();
        sockets[0].emit("listening");
        sockets[0].emit("message", Buffer.from("AG ip=127.0.0.1 port=12345"));
        node.client.emit("close");
        clearTimeout(node.timer);
        node.connect();
        sockets[1].emit("listening");
        sockets[1].emit("message", Buffer.from("AG ip=127.0.0.2 port=23456"));
        expect(node.client.connect).toHaveBeenLastCalledWith(23456, "127.0.0.2");
    });

    it("connects to a V4 device using its discovery announcement", async () => {
        const port = await testServer.start({ host: "127.0.0.1" });
        const sender = createSocket("udp4");
        try {
            node.client.connect.mockRestore();
            let receiver;
            Dgram.createSocket.mockImplementation((options) => {
                receiver = createSocket(options);
                const bind = receiver.bind.bind(receiver);
                receiver.bind = () => bind(0, "127.0.0.1");
                return receiver;
            });
            const connected = new Promise((resolve) => node.updatesEventEmitter.once("connected", resolve));
            node.connect();
            await new Promise((resolve) => receiver.once("listening", resolve));
            await new Promise((resolve, reject) => {
                sender.send(`AG ip=127.0.0.1 port=${port} v=4.0.22`, receiver.address().port, "127.0.0.1",
                    (err) => err ? reject(err) : resolve());
            });
            await connected;
            expect(node.connected).toBe(true);
            expect(node.apiVersion).toBe(4);
            expect(node.info.name).toBe("TestGenius");
        } finally {
            sender.close();
            testServer.stop();
        }
    });

    it("closes discovery even if the node closes before the socket binds", async () => {
        node.connect();
        const socket = sockets[0];
        await helper.unload();
        socket.emit("listening");
        expect(socket.close).toHaveBeenCalledTimes(1);
        socket.emit("message", Buffer.from("AG ip=127.0.0.1 port=9007"));
        expect(node.client.connect).not.toHaveBeenCalled();
    });

    it("reports socket errors and retries discovery", () => {
        jest.useFakeTimers();
        try {
            node.updatesEventEmitter.on("closed", () => {});
            node.connect();
            const warning = jest.spyOn(node, "warn");
            sockets[0].emit("error", new Error("bind failed"));
            expect(warning).toHaveBeenCalledWith("Antenna Genius discovery failed: bind failed");
            jest.advanceTimersByTime(5000);
            expect(sockets).toHaveLength(2);
            sockets[1].emit("listening");
        } finally {
            jest.useRealTimers();
        }
    });
});

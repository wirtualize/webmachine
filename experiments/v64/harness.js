// Browser-side v64 harness. This is the only emulator glue the experiment
// owns: v64 supplies the CPU, devices, BIOS and VGA adapter (BSD-2-Clause).
//
// The page exposes window.v64.state()/send() so the Playwright driver can
// read the serial console and type into the guest without reaching into
// v86 internals. Nothing here mocks the machine: serial bytes and the canvas
// come from the running emulator.
"use strict";

(function()
{
    const state = {
        serial: "",
        pageStartedAt: performance.now(),
        loadedAt: null,
        startedAt: null,
        stoppedAt: null,
        loginAt: null,
        shellAt: null,
        timed: null,
        error: null,
        // The guest sees 512 MiB. v64 keeps the emulator itself in wasm32
        // linear memory; guest RAM is fixed at boot.
        memoryMiB: 512,
        cores: 1,
    };

    let emulator = null;
    const status = document.getElementById("status");
    const screen_container = document.getElementById("screen_container");

    window.v64 = {
        state: () => ({ ...state, serial: state.serial }),
        send: text => {
            if(!emulator) throw new Error("the machine is not running");
            emulator.serial0_send(text);
        },
        // Measures the interval from the host writing a command to the last
        // byte of `marker` arriving on the serial console.
        send_timed: (text, marker) => {
            if(!emulator) throw new Error("the machine is not running");
            state.timed = { marker, start: performance.now(), end: null };
            emulator.serial0_send(text);
        },
        // Canvas facts are read from the live screen, after the guest drew.
        canvas_stats: () => {
            const canvas = screen_container.querySelector("canvas");
            if(!canvas || !canvas.width || !canvas.height) return { width: 0, height: 0, lit: 0, colours: 0 };
            const context = canvas.getContext("2d", { willReadFrequently: true });
            const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
            let lit = 0;
            const colours = new Set();
            for(let i = 0; i < pixels.length; i += 4)
            {
                const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
                if(r || g || b)
                {
                    lit++;
                    colours.add((r << 16) | (g << 8) | b);
                }
            }
            return { width: canvas.width, height: canvas.height, lit, colours: colours.size };
        },
        canvas_png: () => screen_container.querySelector("canvas").toDataURL("image/png"),
    };

    function set_status(text)
    {
        if(status) status.textContent = text;
    }

    async function main()
    {
        const meta = await (await fetch("/meta.json", { cache: "no-store" })).json();
        if(typeof V86 !== "function") throw new Error("v64's build/libv86.js did not define V86");

        emulator = new V86({
            // Release Wasm and the release browser bundle, built by
            // scripts/fetch-v64.mjs. libv86.js resolves the adapter plugin
            // beside itself; the explicit path keeps that independent of the
            // bundle's URL.
            wasm_path: "/v64/build/v86.wasm",
            graphics_adapter: "bochs_vga",
            graphics_adapter_path: "/v64/build/v86-bochs-vga.js",
            bios: { url: "/v64/bios/seabios.bin" },
            vga_bios: { url: "/v64/bios/vgabios.bin" },
            // Streamed with HTTP Range requests, never downloaded whole.
            cdrom: { url: "/image/alpine.iso", async: true, size: meta.iso.size },
            memory_size: state.memoryMiB * 1024 * 1024,
            vram_size: 8 * 1024 * 1024,
            cpu_type: "x86_64",
            cpu_cores: state.cores,
            // This spike uses no NIC and no sound card. The release bundle
            // loads those device plugins lazily, so leaving them at their
            // defaults would fetch two more files for no benefit.
            net_device: { type: "none" },
            audio_device: "none",
            screen_container,
            autostart: false,
            log_level: 0,
            cmdline: "console=ttyS0,115200 earlyprintk=serial,ttyS0,115200 loglevel=7 nokaslr panic=-1 " +
                "modules=loop,squashfs,sd-mod,usb-storage",
        });

        emulator.add_listener("serial0-output-byte", byte => {
            state.serial += String.fromCharCode(byte);
            const now = performance.now();
            const recent = state.serial.slice(-128);
            if(!state.loginAt && recent.includes("localhost login:")) state.loginAt = now;
            if(!state.shellAt && recent.includes("localhost:~#")) state.shellAt = now;
            if(state.timed && !state.timed.end && recent.endsWith("\r\n" + state.timed.marker + "\r\n")) state.timed.end = now;
        });
        emulator.add_listener("emulator-loaded", () => {
            state.loadedAt = performance.now();
            set_status("v64 loaded; starting the Alpine ISO");
        });
        emulator.add_listener("emulator-started", () => {
            state.startedAt = performance.now();
        });
        emulator.add_listener("emulator-stopped", () => {
            state.stoppedAt = performance.now();
        });

        await new Promise((resolve, reject) => {
            emulator.add_listener("emulator-loaded", resolve);
            emulator.add_listener("emulator-error", error => reject(new Error(String(error))));
        });

        emulator.run();
        set_status("booted: " + meta.v64.commit.slice(0, 12) + " · " + meta.iso.name);
    }

    main().catch(error => {
        state.error = String(error && error.stack || error);
        set_status("v64 failed: " + state.error);
        console.error("v64 harness:", error);
    });
})();

# Part 2 Design Specification: Verified Electronics & Wiring Integration

> **Core Principle:** *The model proposes, deterministic code decides.*
> No wiring step is shown to the user until deterministic validation in [`checker.py`](../checker.py) passes. Anything unverified on a safety-critical pin fails closed.

---

## 1. Parts Library Format

### 1.1 Schema Structure
Part 2 extends [`parts.json`](../parts.json) and [`schemas/datasheet_extraction.schema.json`](../schemas/datasheet_extraction.schema.json) so every component definition carries:
- **`id`**: Unique canonical component type key (e.g., `"raspberry_pi_4"`, `"ws2812b_matrix_8x8"`).
- **`pins`**: Map of pin names to pin specs:
  - **`role`**: One of `"gpio"`, `"power"`, `"ground"`, `"signal_in"` (or `"input"`), `"signal_out"` (or `"output"`), `"anode"`, `"cathode"`, `"passive"`.
  - **Electrical limits**: `level` (nominal logic voltage, V), `v` (power rail voltage, V), `voltage_range` (`{ "min": V, "max": V }`), `max_source_ma`, `max_sink_ma` (number or `"UNVERIFIED"`).
- **`verified`** *(boolean)*: Explicit verification flag on the pin/limit (or `false` when any bound uses `"UNVERIFIED"`).
- **`source`**: Structured datasheet citation (`url`, `page`, `exact_value`, and optional `document_sha256` matching `datasheet_ingest.py`).

### 1.2 Fail-Closed vs. Conservative Default Policy
Consistent with [`README.md`](../README.md), [`docs/DESIGN.md`](./DESIGN.md), and [`checker.py`](../checker.py):
- **Safety-critical pins (`role` in `"gpio"`, `"power"`):** If `max_source_ma`, `level`, or `v` has `verified: false` (or `"UNVERIFIED"`), the checker **blocks the design** (fail closed).
- **Non-critical operating estimates (`role` in `"signal_out"`/`"output"` on peripherals, or `max_sink_ma` on inputs):** If `verified: false`, the checker emits a warning and enforces the conservative defaults in `checker.py`:
  - `DEFAULT_UNVERIFIED_MAX_SOURCE_MA = 8.0` mA
  - `DEFAULT_UNVERIFIED_MAX_SINK_MA = 5.0` mA

### 1.3 Example Part Schema (`raspberry_pi_4`)

```json
{
  "id": "raspberry_pi_4",
  "part_type": "mcu",
  "pins": {
    "3V3": {
      "role": "power",
      "v": 3.3,
      "voltage_range": { "min": 3.2, "max": 3.4 },
      "max_source_ma": 500,
      "verified": false,
      "source": {
        "url": "https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-datasheet.pdf",
        "page": null,
        "exact_value": "UNVERIFIED — header 3V3 regulator budget depends on board load; use conservative limit or fail closed on power pin until verified"
      }
    },
    "5V": {
      "role": "power",
      "v": 5.0,
      "voltage_range": { "min": 4.75, "max": 5.25 },
      "max_source_ma": 1000,
      "verified": false,
      "source": {
        "url": "https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-datasheet.pdf",
        "page": null,
        "exact_value": "UNVERIFIED — pass-through from USB-C PSU minus Pi load"
      }
    },
    "GND": {
      "role": "ground",
      "verified": true,
      "source": {
        "url": "https://datasheets.raspberrypi.com/rpi4/raspberry-pi-4-datasheet.pdf",
        "page": 8,
        "exact_value": "40-pin GPIO header Ground pins"
      }
    },
    "GPIO17": {
      "role": "gpio",
      "level": 3.3,
      "voltage_range": { "min": -0.3, "max": 3.6 },
      "max_source_ma": 16,
      "max_sink_ma": 16,
      "verified": true,
      "source": {
        "url": "https://datasheets.raspberrypi.com/bcm2711/bcm2711-peripherals.pdf",
        "page": 85,
        "exact_value": "3.3V GPIO, max recommended drive strength 16 mA per pin"
      }
    }
  }
}
```

> Note: Exact PDF page numbers for `raspberry_pi_4` (`3V3`, `5V`, `GPIO17`) must be confirmed against a locally ingested PDF via `datasheet_ingest.py` before marking `verified: true` on the power rails.

---

## 2. Netlist Format

The LLM outputs a declarative JSON netlist matching [`examples/blink_led.json`](../examples/blink_led.json) and [`docs/PHASE2.md`](./PHASE2.md); `checker.py` validates it before any wiring step is emitted.

- **`name`** *(string)*: Build identifier.
- **`parts`** *(object)*: Maps instance IDs (`"pi"`, `"r1"`, `"led1"`) to library part IDs (`"raspberry_pi_4"`, `"resistor"`, `"led"`).
- **`values`** *(object)*: Component scalar values (resistance in $\Omega$, capacitance in $\mu\text{F}$, LED count, etc.).
- **`nets`** *(object)*: Named electrical nets mapping net names to arrays of `"<part_id>.<pin>"` connections.

### Example: `GPIO17 -> 330 Ω -> LED anode, LED cathode -> GND`

```json
{
  "name": "blink_led",
  "parts": {
    "pi": "raspberry_pi_4",
    "r1": "resistor",
    "led1": "led"
  },
  "values": {
    "r1": 330
  },
  "nets": {
    "SIGNAL": ["pi.GPIO17", "r1.a"],
    "LED_ANODE": ["r1.b", "led1.anode"],
    "GND": ["led1.cathode", "pi.GND"]
  }
}
```

---

## 3. Checker Rules for the First Slice

The first slice enforces the deterministic rules already established in [`checker.py`](../checker.py) (and verified in [`tests/test_checker.py`](../tests/test_checker.py)):

1. **Valid Pin & Part References:** Every `<part_id>.<pin>` in `nets` must reference a declared instance in `parts`, a known component in `parts.json`, and an existing pin on that component. Any unknown pin or unknown part is rejected immediately.
2. **Fail-Closed on Unverified GPIO/Power Limits:** Any referenced `gpio` pin with unverified `max_source_ma` or `level`, or `power` pin with unverified `v` or `max_source_ma`, blocks the build.
3. **Pin Exclusivity:** A single physical pin (`pi.GPIO17`, `r1.a`, etc.) may appear in at most one net.
4. **3.3 V Logic / No 5 V on GPIO:**
   - Reject any net containing both a `3.3 V` `gpio` pin and a `5.0 V` `power` pin (`"5.0V pin on a 3.3V GPIO net"`).
   - Reject any net where a `5.0 V` `output` / `signal_out` sensor pin connects directly to a `3.3 V` `gpio` pin.
5. **LED Polarity & Current Limiting:**
   - `led.cathode` must connect to a net containing a `ground` pin.
   - `led.anode` must connect to a net containing a `resistor` whose opposite pin connects to the driver (`gpio`, `output`, or `power`) net.
   - **LED Current Formula:**
     $$I_{\text{LED}}\;(\text{mA}) = \frac{V_{\text{source}} - V_f}{R} \times 1000$$
   - **Pass/Fail Thresholds for `GPIO17 -> 330 Ω -> LED` (`V_source = 3.3 V`, `V_f = 2.0 V`, `GPIO max = 16 mA`, `LED max = 20 mA`):**
     - With $R = 330\ \Omega$: $I_{\text{LED}} = \frac{3.3 - 2.0}{330} \times 1000 = 3.94\ \text{mA} \le 16\ \text{mA}$ (and $\le 20\ \text{mA}$) $\rightarrow$ **PASS**.
     - Minimum safe resistance before exceeding the 16 mA GPIO limit: $R_{\min} = \frac{3.3 - 2.0}{0.016} = 81.25\ \Omega$ (e.g., $47\ \Omega \Rightarrow 27.7\ \text{mA} > 16\ \text{mA} \rightarrow$ **FAIL**).

> **Browser/Server Architecture Note:** Keep `checker.py` as the single source of truth invoked by `server/generateServer.ts` (via Python subprocess, matching how the existing Python tests drive Node runners) rather than duplicating electrical rules in TypeScript. A TS equivalent is only needed if offline browser-only checking without `dev:server` is required later.

---

## 4. Wiring Steps & 3D Scene Integration

### 4.1 Mapping a Checked Netlist to `SceneStep`s
Once `checker.py` returns zero errors, [`renderer.py`](../renderer.py) classifies nets into three ordered subsystems:
1. **`Power` steps** (`GND`, `3V3`, `5V`, `VCC` rails) — wired first with power disconnected.
2. **`Signal` steps** (`GPIO` / sensor / level-shifter nets).
3. **`Output` steps** (resistor-to-LED, loads).
4. **Final power-on verification step.**

Each subsystem maps to one `SceneStep` in `schemas/scene.schema.json`:
- `title` / `description`: Subsystem instruction plus the multimeter continuity check (`"Check: multimeter continuity between pi.GPIO17 and r1.a should beep."`).
- `proTip`: Polarity or safety reminder (e.g., `"Verify power is disconnected before wiring; longer LED lead is anode."`).
- `parts`: Physical `ScenePart` entries for the components introduced in that step (e.g., `raspberry_pi_4` board, resistor, LED body) rendered using existing primitives (`box`, `cylinder`, `extrude`).

### 4.2 Recommendation: Step Text First, `tube` Primitive in a Later Slice
- **Option A — New `tube` primitive (`THREE.TubeGeometry` along `[x, y, z]` waypoints):** Builds directly on `HelixCurve` + `THREE.TubeGeometry` already in `src/three-scene.ts` (`buildSpringGeometry`) and follows the same schema/validator/normalization pattern as `extrude`. However, rendering accurate wires requires every electronic component to declare 3D pin coordinates (`pin_anchors`) and obstacle-free routing paths, otherwise wires float or clip through boards.
- **Option B — Step text + multimeter checks (with physical components rendered as `box`/`cylinder`/`extrude`):** Uses `renderer.py`'s existing net-to-step translation and `SceneStep` schema immediately with zero 3D pin-anchor or routing math.

**Recommendation:** **Start with Option B for Slice 1, then add a `tube` primitive (Option A) once component 3D pin anchors exist.** This delivers safe, verified wiring steps in the existing 3D viewer immediately without coupling electrical safety validation to 3D cable-routing heuristics.

---

## 5. Second Slice: WS2812B LED Matrix + 5 V Supply + Level Shifter

Supporting an addressable 5 V WS2812B matrix driven by a 3.3 V Raspberry Pi adds five deterministic checks in `checker.py`:

1. **5 V Supply Current Budget:**
   - Calculate worst-case matrix draw: $I_{\text{matrix\_max}} = N_{\text{LEDs}} \times I_{\text{pixel\_max}}$ plus Pi/peripherals if shared.
   - Verify total load $\le \text{PSU.max\_source\_ma}$ (fail closed if PSU rating is unverified).
   - Reject powering a matrix directly from `pi.5V` when total draw exceeds a verified Pi header pass-through cap.
2. **Logic-Level Shifting (3.3 V GPIO $\rightarrow$ 5 V `DIN`):**
   - Because WS2812B requires $V_{IH} \ge 0.7 \times V_{DD} = 3.5\ \text{V}$ at $V_{DD} = 5.0\ \text{V}$, reject direct connection from a `3.3 V` GPIO pin to a `5.0 V` addressable data input.
   - Require a level shifter instance (e.g., `74AHCT125`) with `VCCA` on `3.3 V`, `VCCB` on `5.0 V`, common `GND`, and high-speed push-pull topology compatible with the 800 kHz WS2812B protocol (warn/reject slow I²C MOSFET shifters such as BSS138 boards for 800 kHz data).
3. **Decoupling Capacitor:**
   - Require a bulk capacitor across `5V` and `GND` near the matrix power input (e.g., $\ge 470\ \mu\text{F}$ electrolytic rated $\ge 6.3\ \text{V}$, commonly $1000\ \mu\text{F}$ 6.3 V+ per NeoPixel guides), plus verify capacitor polarity (`anode`/`pos` on `5V`, `cathode`/`neg` on `GND`).
4. **Power Injection Points:**
   - When $I_{\text{matrix\_max}}$ exceeds a single connector/trace limit (e.g., $> 2000\ \text{mA}$ or matrix size $> 64$ LEDs at full white), require multiple `5V`/`GND` injection nets (or explicit `power_injection` pins) connected to the external 5 V PSU rather than a single feed.
5. **Data Line Series Resistor (Recommended):**
   - Warn if no series damping resistor (~$300\text{–}470\ \Omega$) is placed between the level shifter output and `matrix.DIN`.

### Datasheet Verifiability Breakdown

| Parameter / Rule | Verifiable from Datasheet? | Notes |
| :--- | :--- | :--- |
| WS2812B $V_{IH}$ threshold ($0.7 \times V_{DD}$), timing (800 kHz) | **Yes (Datasheet)** | Worldsemi WS2812B datasheet |
| WS2812B max per-pixel current (~60 mA full white, 3 channels × ~20 mA) | **Yes (Datasheet)** | Must verify exact LED revision (WS2812B vs WS2812B-V5 / Eco) |
| `74AHCT125` $V_{IH}$ (2.0 V TTL input), $V_{OH}$, propagation delay | **Yes (Datasheet)** | TI / Nexperia `74AHCT125` datasheet |
| External 5 V PSU rated `max_source_ma` and ripple | **Yes (PSU Spec / Datasheet)** | Required; fail closed if unverified |
| Capacitor voltage rating & capacitance | **Yes (Part Spec)** | Must exceed rail voltage with margin (e.g., $\ge 10\ \text{V}$ on 5 V rail) |
| User's runtime brightness / average duty cycle | **No (Cannot verify)** | Software/content dependent; safety budget must default to worst-case full white unless capped |
| Matrix PCB trace copper thickness & jumper wire AWG voltage drop | **No (Cannot verify from IC datasheet)** | Depends on specific matrix board & user's physical wires; must use conservative current-per-injection-point threshold |
| Raspberry Pi 4 header `5V` pin max safe pass-through current | **Partially / Board-dependent** | Depends on USB-C PSU headroom and Pi CPU/USB load; treat conservatively or disallow high-current matrix power via Pi header |

---

## 6. Open Questions for the Owner

1. **Checker Runtime Integration (`checker.py` vs. TS port):**
   Should `server/generateServer.ts` invoke `checker.py` directly via a Python subprocess (single source of truth, zero rule drift), or should we maintain a parallel TypeScript checker in `src/`?
   - *Recommended default:* **Invoke `checker.py` from `server/generateServer.ts`** via subprocess (`python3`), matching the repo's existing Python/Node test bridge and avoiding duplicate safety logic.
2. **Combined vs. Separate LLM Calls for Netlist + 3D Build:**
   Should an electronics build request generate the netlist first (validated by `checker.py`), and then deterministically convert it to `SceneStep`s via `renderer.py` (or a scene adapter), rather than asking the LLM to emit raw 3D coordinates and netlists in one pass?
   - *Recommended default:* **Generate and check the netlist JSON first**, then deterministically generate `SceneStep` wiring steps + component meshes from the validated netlist.
3. **Wire Rendering (`tube` primitive vs. text-only in Slice 1):**
   Confirm starting with text + multimeter continuity checks in Slice 1 and deferring the 3D `tube` wire primitive until Slice 2/3 when components have 3D pin anchor coordinates.
   - *Recommended default:* **Text + multimeter steps in Slice 1; add `tube` primitive after Slice 1 passes end-to-end.**
4. **WS2812B Power Source Policy:**
   Should `checker.py` strictly block powering a WS2812B matrix from `pi.5V` above a small threshold (e.g., $> 500\ \text{mA}$ worst-case, i.e., $> 8$ LEDs at 60 mA) and require an external 5 V PSU?
   - *Recommended default:* **Yes — block `pi.5V` for loads $> 500\ \text{mA}$ and require an external 5 V PSU.**
5. **WS2812B Brightness Scaling vs. Worst-Case Full-White Budget:**
   Should the supply current budget always check 100% full-white current ($60\ \text{mA/LED}$), or allow a user-declared software brightness cap?
   - *Recommended default:* **Always enforce worst-case 100% full-white current** (`60 mA/LED` or verified datasheet value) because a microcontroller crash/boot glitch can drive pixels at full brightness.
6. **Power Injection Threshold:**
   What conservative single-feed current limit should trigger the multi-point power injection rule for WS2812B matrices?
   - *Recommended default:* **2000 mA (2.0 A) max per injection point** (approx. 33 LEDs at 60 mA worst-case) until board trace specs are verified.

---

## 7. Ordered Implementation Task List

1. **Smallest Testable Slice — Verified Parts Schema + Netlist Check Endpoint + `blink_led` Adapter:**
   - Extend `parts.json` validation to support `source` (`url`, `page`, `exact_value`) and `verified` boolean while staying backward-compatible with `"UNVERIFIED"`.
   - Add a deterministic netlist-to-`SceneStep` translator (wrapping `checker.check_with_warnings` + `renderer.generate_steps`) and unit tests verifying `examples/blink_led.json` passes and `47 Ω` / unknown pin / `5V` on GPIO fail closed.
2. **Netlist Generation & Bounded Retry Loop in Server Pipeline:**
   - Add netlist prompt + bounded retry loop (reusing `generatePipeline.ts` retry patterns) so LLM netlist proposals are checked by `checker.py` and errors feed back into retries before anything reaches the viewer.
3. **UI Wiring Step Integration:**
   - Display checked wiring steps (`Power` $\rightarrow$ `Signal` $\rightarrow$ `Output`), multimeter continuity checks, and component `ScenePart`s in `DeskBuilderViewer` / `RightPartsWidget`, clearly blocking the UI if checker fails.
4. **3D Pin Anchors & `tube` Wire Primitive:**
   - Add `tube` primitive (`THREE.TubeGeometry` over 3D waypoints, normalized and validated like `extrude`) and component pin offsets so checked nets render as colored 3D wires between pins.
5. **Second Slice (WS2812B Matrix, External 5 V PSU, `74AHCT125`, Decoupling Cap, Power Injection):**
   - Ingest and validate datasheets for `ws2812b`, `74ahct125`, and `psu_5v` via `datasheet_ingest.py` / `datasheet_schema.py`.
   - Implement and test the 5 second-slice rules in `checker.py` and `tests/test_checker.py`.

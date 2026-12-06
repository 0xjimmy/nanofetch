import { useEffect, useRef } from "react";

const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

type Dot = {
  ox: number;
  oy: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  accent: boolean;
  size: number;
};

export function NanoFetchLogo({ name = "NanoFetch" }: { name?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const width = 168;
    const height = 36;
    let dpr = Math.max(2, Math.min(Math.ceil(window.devicePixelRatio || 2), 4));
    let dots: Dot[] = [];
    let pointer = { x: -999, y: -999, active: false };
    let rafId = 0;
    let animating = false;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    const getColors = () => {
      const dark = document.documentElement.classList.contains("dark");
      return {
        ink: dark ? "#f8fafc" : "#0b0b0c",
        accent: dark ? "#5eead4" : "#08664b",
      };
    };

    const buildDots = () => {
      dpr = Math.max(2, Math.min(Math.ceil(window.devicePixelRatio || 2), 4));
      const pw = width * dpr;
      const ph = height * dpr;
      canvas.width = pw;
      canvas.height = ph;

      const off = document.createElement("canvas");
      off.width = pw;
      off.height = ph;
      const octx = off.getContext("2d");
      if (!octx) return;
      octx.clearRect(0, 0, pw, ph);
      octx.font = `700 ${24 * dpr}px "Cal Sans", "Geist", ui-sans-serif, system-ui, sans-serif`;
      octx.textBaseline = "middle";
      if ("letterSpacing" in octx) {
        (octx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${0.8 * dpr}px`;
      }
      // Subtle stroke boosts weight cleanly on Cal Sans so stems feel bold and crisp
      octx.lineWidth = Math.max(1, Math.round(0.75 * dpr));
      octx.lineJoin = "round";
      octx.strokeStyle = "#000";
      octx.fillStyle = "#000";
      octx.strokeText(name, 2 * dpr, ph / 2 + dpr);
      octx.fillText(name, 2 * dpr, ph / 2 + dpr);

      const img = octx.getImageData(0, 0, pw, ph).data;
      // Integer physical pixel step: 2 physical px at 2x/3x, 3 at 4x -> razor-sharp zero blur!
      const cell = dpr >= 4 ? 3 : 2;
      const built: Dot[] = [];

      let minY = ph;
      let maxY = 0;
      let minX = pw;
      let maxX = 0;
      for (let y = 0; y < ph; y += cell) {
        for (let x = 0; x < pw; x += cell) {
          if ((img[(y * pw + x) * 4 + 3] ?? 0) > 120) {
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
          }
        }
      }
      const spanY = Math.max(1, maxY - minY);
      const spanX = Math.max(1, maxX - minX);

      for (let y = minY; y <= maxY; y += cell) {
        for (let x = minX; x <= maxX; x += cell) {
          const sy = Math.min(ph - 1, y + (cell >> 1));
          const sx = Math.min(pw - 1, x + (cell >> 1));
          const a = img[(sy * pw + sx) * 4 + 3] ?? 0;
          if (a < 110) continue;

          const vPos = (y - minY) / spanY;
          const hPos = (x - minX) / spanX;
          const threshold = (BAYER_4X4[Math.floor((y - minY) / cell) & 3]![Math.floor((x - minX) / cell) & 3]! + 0.5) / 16;

          const wave = Math.sin(hPos * Math.PI * 2.4) * 0.05;
          const ditherZone = vPos - (0.62 + wave);
          if (ditherZone > 0) {
            const density = Math.max(0.18, 1 - ditherZone * 2.05);
            if (density < threshold) continue;
          }

          const accent = ditherZone > -0.02 && threshold < 0.8;
          built.push({
            ox: x,
            oy: y,
            x,
            y,
            vx: 0,
            vy: 0,
            accent,
            size: cell,
          });
        }
      }
      dots = built;
    };

    const render = () => {
      const { ink, accent } = getColors();
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      let moving = false;
      const radius = 26 * dpr;
      const px = pointer.x * dpr;
      const py = pointer.y * dpr;

      for (let i = 0; i < dots.length; i++) {
        const d = dots[i]!;
        if (!reducedMotion) {
          if (pointer.active) {
            const dx = d.x - px;
            const dy = d.y - py;
            const dist = Math.hypot(dx, dy);
            if (dist < radius && dist > 0.01) {
              const force = (1 - dist / radius) * 2.2 * dpr;
              d.vx += (dx / dist) * force;
              d.vy += (dy / dist) * force + Math.sin(d.ox * 0.2) * 0.18 * dpr;
            }
          }
          d.vx += (d.ox - d.x) * 0.25;
          d.vy += (d.oy - d.y) * 0.25;
          d.vx *= 0.68;
          d.vy *= 0.68;
          d.x += d.vx;
          d.y += d.vy;

          if (Math.abs(d.ox - d.x) > 0.15 || Math.abs(d.oy - d.y) > 0.15 || Math.abs(d.vx) > 0.15 || Math.abs(d.vy) > 0.15) {
            moving = true;
          } else {
            d.x = d.ox;
            d.y = d.oy;
          }
        }

        const displaced = Math.hypot(d.x - d.ox, d.y - d.oy);
        ctx.fillStyle = d.accent || displaced > 0.9 * dpr ? accent : ink;
        // Exact integer physical pixel coordinates -> zero subpixel blur at any zoom!
        ctx.fillRect(Math.round(d.x), Math.round(d.y), d.size, d.size);
      }

      if (moving || pointer.active) {
        rafId = requestAnimationFrame(render);
      } else {
        animating = false;
      }
    };

    const kick = () => {
      if (!animating) {
        animating = true;
        rafId = requestAnimationFrame(render);
      }
    };

    const onMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointer = {
        x: ((e.clientX - rect.left) / rect.width) * width,
        y: ((e.clientY - rect.top) / rect.height) * height,
        active: true,
      };
      kick();
    };

    const onLeave = () => {
      pointer.active = false;
      kick();
    };

    const init = () => {
      buildDots();
      render();
    };

    init();
    void document.fonts?.ready.then(init);

    const onResize = () => init();
    window.addEventListener("resize", onResize);

    const themeObserver = new MutationObserver(() => render());
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerleave", onLeave);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResize);
      themeObserver.disconnect();
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
    };
  }, [name]);

  return (
    <span className="relative inline-flex items-center">
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="block h-[36px] w-[168px] select-none [image-rendering:pixelated]"
      />
      <span className="sr-only">{name}</span>
    </span>
  );
}

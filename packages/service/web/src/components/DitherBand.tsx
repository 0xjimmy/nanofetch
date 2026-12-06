import { cn } from "cn";
import { useEffect, useRef } from "react";

const vertexSource = `#version 300 es
void main() {
  const vec2 triangle[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  gl_Position = vec4(triangle[gl_VertexID], 0.0, 1.0);
}`;

const fragmentSource = `#version 300 es
precision mediump float;
uniform vec2 size;
uniform float pixelSize;
uniform float isDark;
out vec4 color;
void main() {
  const float bayer[16] = float[16](
    0.0, 8.0, 2.0, 10.0,
    12.0, 4.0, 14.0, 6.0,
    3.0, 11.0, 1.0, 9.0,
    15.0, 7.0, 13.0, 5.0
  );
  vec2 cell = floor(gl_FragCoord.xy / pixelSize);
  vec2 uv = cell * pixelSize / size;
  float waveA = 0.14 + 0.16 * sin(uv.x * 8.0 + 0.4) + 0.09 * cos(uv.x * 16.0);
  float waveB = 0.08 * sin(uv.x * 13.0 - 1.2);
  float density = smoothstep(0.10, 0.88, 0.56 + waveA + waveB - uv.y) * 0.68;
  int index = int(mod(cell.x, 4.0)) + 4 * int(mod(cell.y, 4.0));
  float pixel = step((bayer[index] + 0.5) / 16.0, density);
  vec3 tint = mix(vec3(0.03, 0.40, 0.30), vec3(0.45, 0.85, 0.72), isDark);
  float alpha = mix(0.34, 0.28, isDark);
  color = vec4(tint, pixel * alpha);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
}

export function DitherBand({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const gl = canvas?.getContext("webgl2", { alpha: true, antialias: false, powerPreference: "low-power" });
    if (!canvas || !gl) return;
    const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource);
    const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
    const program = gl.createProgram();
    if (program && vertex && fragment) {
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
    }
    if (vertex) gl.deleteShader(vertex);
    if (fragment) gl.deleteShader(fragment);
    if (!program || !gl.getProgramParameter(program, gl.LINK_STATUS)) {
      if (program) gl.deleteProgram(program);
      return;
    }

    const sizeLoc = gl.getUniformLocation(program, "size");
    const pixelSizeLoc = gl.getUniformLocation(program, "pixelSize");
    const darkLoc = gl.getUniformLocation(program, "isDark");

    const draw = () => {
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * scale));
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * scale));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(program);
      gl.uniform2f(sizeLoc, canvas.width, canvas.height);
      gl.uniform1f(pixelSizeLoc, 3.5 * scale);
      gl.uniform1f(darkLoc, document.documentElement.classList.contains("dark") ? 1 : 0);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    const themeObserver = new MutationObserver(draw);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    draw();
    return () => {
      observer.disconnect();
      themeObserver.disconnect();
      gl.deleteProgram(program);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={cn("pointer-events-none absolute inset-x-0 bottom-0 h-44 w-full sm:h-56", className)}
    />
  );
}

const COLS = 15;
const ROWS = 7;

function cellOpacity(col: number, row: number) {
  const distance = Math.hypot((col - (COLS - 1) / 2) / (COLS / 2), (row - (ROWS - 1) / 2) / (ROWS / 2));
  return Math.min(1, Math.max(0, (1 - distance) / 0.5));
}

/** Crisp fading grid backdrop so clear liquid glass controls visibly bend lines behind them. */
export function BackdropGrid({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute top-1/2 left-1/2 -z-10 grid -translate-x-1/2 -translate-y-1/2 grid-cols-[repeat(15,40px)]",
        className,
      )}
    >
      {Array.from({ length: COLS * ROWS }, (_, i) => (
        <span key={i} className="relative size-10" style={{ opacity: cellOpacity(i % COLS, Math.floor(i / COLS)) }}>
          <span className="absolute inset-x-0 top-0 h-px bg-positive/20 dark:bg-foreground/12" />
          <span className="absolute inset-y-0 left-0 w-px bg-positive/20 dark:bg-foreground/12" />
        </span>
      ))}
    </div>
  );
}

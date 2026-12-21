import React, { useEffect, useRef } from 'react';

interface Props {
  /** Incrementing trigger counter — each bump spawns a fresh AE86 inertia drift across the chat area */
  triggerId: number;
}

interface SmokeParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  alpha: number;
  grow: number;
  fade: number;
  isSpark?: boolean;
  color?: string;
}

interface SkidSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  alpha: number;
}

interface DriftRun {
  startedAt: number;
  durationMs: number;
  prevRearLeft?: { x: number; y: number };
  prevRearRight?: { x: number; y: number };
  lastBackfireAt: number;
}

function playDriftSfx(): void {
  try {
    const audio = new Audio('./kansei-dorifto.mp3');
    audio.volume = 0.85;
    void audio.play().catch(() => {});
  } catch {
    // Audio optional
  }
}

/** Draw Takumi's Panda AE86 Sprinter Trueno (top-down 3/4 style) facing +X at local origin */
function drawPandaAE86(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  angleRad: number,
  scale: number,
  brakeIntensity: number,
  steerAngle: number
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angleRad);
  ctx.scale(scale, scale);

  // Car dimensions: length 126 (-63..+63), width 56 (-28..+28), front = +X, rear = -X

  // Warm yellow pop-up headlight cones projecting forward
  const leftBeam = ctx.createLinearGradient(58, -16, 290, -42);
  leftBeam.addColorStop(0, 'rgba(255, 244, 185, 0.52)');
  leftBeam.addColorStop(0.55, 'rgba(255, 232, 140, 0.16)');
  leftBeam.addColorStop(1, 'rgba(255, 232, 140, 0)');
  ctx.fillStyle = leftBeam;
  ctx.beginPath();
  ctx.moveTo(58, -21);
  ctx.lineTo(290, -72);
  ctx.lineTo(290, 4);
  ctx.lineTo(58, -10);
  ctx.closePath();
  ctx.fill();

  const rightBeam = ctx.createLinearGradient(58, 16, 290, 42);
  rightBeam.addColorStop(0, 'rgba(255, 244, 185, 0.52)');
  rightBeam.addColorStop(0.55, 'rgba(255, 232, 140, 0.16)');
  rightBeam.addColorStop(1, 'rgba(255, 232, 140, 0)');
  ctx.fillStyle = rightBeam;
  ctx.beginPath();
  ctx.moveTo(58, 10);
  ctx.lineTo(290, -4);
  ctx.lineTo(290, 72);
  ctx.lineTo(58, 21);
  ctx.closePath();
  ctx.fill();

  // Ground drop shadow
  ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
  ctx.beginPath();
  ctx.roundRect(-64, -27, 130, 58, 10);
  ctx.fill();

  // Four black tires (front wheels counter-steered into the slide!)
  const drawWheel = (wx: number, wy: number, steer: number) => {
    ctx.save();
    ctx.translate(wx, wy);
    ctx.rotate(steer);
    ctx.fillStyle = '#0c0d10';
    ctx.beginPath();
    ctx.roundRect(-11, -5, 22, 10, 3);
    ctx.fill();
    ctx.restore();
  };
  drawWheel(37, -28, steerAngle);
  drawWheel(37, 28, steerAngle);
  drawWheel(-37, -28, 0);
  drawWheel(-37, 28, 0);

  // Classic AE86 Panda two-tone chassis: black bumper/skirt base
  ctx.fillStyle = '#14161c';
  ctx.beginPath();
  ctx.roundRect(-63, -27, 126, 54, 7);
  ctx.fill();

  // Crisp white upper Trueno body
  ctx.fillStyle = '#f3f5f8';
  ctx.beginPath();
  ctx.roundRect(-58, -24, 117, 48, 6);
  ctx.fill();

  // Signature panda black side trim / beltline stripes
  ctx.fillStyle = '#171920';
  ctx.fillRect(-58, -24, 117, 3.2);
  ctx.fillRect(-58, 20.8, 117, 3.2);

  // Subtle hood lines + black front vent
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.25)';
  ctx.lineWidth = 1;
  ctx.strokeRect(20, -19, 36, 38);
  ctx.fillStyle = '#1b1f29';
  ctx.fillRect(24, -13, 5, 26);

  // Pop-up headlights (extended!)
  ctx.fillStyle = '#1e222b';
  ctx.fillRect(49, -22, 11, 13);
  ctx.fillRect(49, 9, 11, 13);
  ctx.fillStyle = '#fff5bd';
  ctx.fillRect(58, -21, 3.5, 11);
  ctx.fillRect(58, 10, 3.5, 11);

  // Dark tinted front windshield
  const glassGrad = ctx.createLinearGradient(8, -20, 26, 20);
  glassGrad.addColorStop(0, '#1e293b');
  glassGrad.addColorStop(0.5, '#334155');
  glassGrad.addColorStop(1, '#0f172a');
  ctx.fillStyle = glassGrad;
  ctx.beginPath();
  ctx.moveTo(22, -20);
  ctx.lineTo(22, 20);
  ctx.lineTo(6, 17);
  ctx.lineTo(6, -17);
  ctx.closePath();
  ctx.fill();

  // Roof (white Trueno roof with subtle highlight)
  ctx.fillStyle = '#e8ecf2';
  ctx.beginPath();
  ctx.roundRect(-27, -17, 34, 34, 3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.22)';
  ctx.lineWidth = 1;
  ctx.strokeRect(-27, -17, 34, 34);

  // Hatchback rear glass
  ctx.fillStyle = '#151d2b';
  ctx.beginPath();
  ctx.moveTo(-27, -17);
  ctx.lineTo(-27, 17);
  ctx.lineTo(-52, 20);
  ctx.lineTo(-52, -20);
  ctx.closePath();
  ctx.fill();
  // Rear defroster lines
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 0.7;
  for (let ly = -12; ly <= 12; ly += 6) {
    ctx.beginPath();
    ctx.moveTo(-30, ly);
    ctx.lineTo(-49, ly);
    ctx.stroke();
  }

  // Side mirrors
  ctx.fillStyle = '#14161c';
  ctx.fillRect(15, -28.5, 6, 4.5);
  ctx.fillRect(15, 24, 6, 4.5);

  // Iconic "藤原とうふ店" kanji decal along right door edge!
  ctx.save();
  ctx.fillStyle = '#111827';
  ctx.font = 'bold 5.5px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('藤原とうふ店', -4, 23.2);
  ctx.restore();

  // Rear Trueno taillights + bright red brake glow during drift
  ctx.fillStyle = '#ef4444';
  ctx.fillRect(-62, -22, 3.5, 14);
  ctx.fillRect(-62, 8, 3.5, 14);
  ctx.fillStyle = '#f59e0b';
  ctx.fillRect(-62, -22, 3.5, 4);
  ctx.fillRect(-62, 18, 3.5, 4);

  if (brakeIntensity > 0.1) {
    const glowA = Math.min(0.85, brakeIntensity * 0.75);
    const tlGlow = ctx.createRadialGradient(-64, -15, 1, -64, -15, 26);
    tlGlow.addColorStop(0, `rgba(255, 45, 55, ${glowA})`);
    tlGlow.addColorStop(1, 'rgba(255, 45, 55, 0)');
    ctx.fillStyle = tlGlow;
    ctx.beginPath();
    ctx.arc(-64, -15, 26, 0, Math.PI * 2);
    ctx.fill();

    const trGlow = ctx.createRadialGradient(-64, 15, 1, -64, 15, 26);
    trGlow.addColorStop(0, `rgba(255, 45, 55, ${glowA})`);
    trGlow.addColorStop(1, 'rgba(255, 45, 55, 0)');
    ctx.fillStyle = trGlow;
    ctx.beginPath();
    ctx.arc(-64, 15, 26, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

export const KanseiDoriftoOverlay: React.FC<Props> = ({ triggerId }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const runsRef = useRef<DriftRun[]>([]);
  const smokeRef = useRef<SmokeParticle[]>([]);
  const skidsRef = useRef<SkidSegment[]>([]);
  const bannerUntilRef = useRef<number>(0);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (triggerId <= 0) return;

    const now = performance.now();
    runsRef.current.push({
      startedAt: now,
      durationMs: 4150,
      lastBackfireAt: 0,
    });
    bannerUntilRef.current = now + 3800;
    playDriftSfx();

    const startLoop = () => {
      if (rafRef.current !== null) return;

      const tick = (ts: number) => {
        const canvas = canvasRef.current;
        if (!canvas) {
          rafRef.current = null;
          return;
        }
        const rect = canvas.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const targetW = Math.max(1, Math.floor(rect.width * dpr));
        const targetH = Math.max(1, Math.floor(rect.height * dpr));
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) {
          rafRef.current = null;
          return;
        }

        ctx.save();
        ctx.scale(dpr, dpr);
        const W = rect.width;
        const H = rect.height;
        ctx.clearRect(0, 0, W, H);

        // 1. Draw & gradually fade persistent rubber skid marks
        ctx.lineCap = 'round';
        ctx.lineWidth = 5.5;
        const nextSkids: SkidSegment[] = [];
        for (const seg of skidsRef.current) {
          seg.alpha -= 0.0055;
          if (seg.alpha <= 0.01) continue;
          ctx.strokeStyle = `rgba(12, 14, 18, ${seg.alpha * 0.62})`;
          ctx.beginPath();
          ctx.moveTo(seg.x1, seg.y1);
          ctx.lineTo(seg.x2, seg.y2);
          ctx.stroke();
          nextSkids.push(seg);
        }
        skidsRef.current = nextSkids;

        // 2. Subtle Initial D manga speed lines while a drift is active
        const activeBannerRem = bannerUntilRef.current - ts;
        if (runsRef.current.length > 0 && activeBannerRem > 0) {
          const lineAlpha = Math.min(1, activeBannerRem / 600) * 0.14;
          ctx.strokeStyle = `rgba(255, 255, 255, ${lineAlpha})`;
          ctx.lineWidth = 1.5;
          for (let i = 0; i < 16; i++) {
            const ly = ((i * 67 + (ts * 0.35)) % H);
            const lx = ((i * 211 - ts * 1.4) % (W + 300) + (W + 300)) % (W + 300) - 150;
            ctx.beginPath();
            ctx.moveTo(lx, ly);
            ctx.lineTo(lx + 110 + (i % 4) * 35, ly - 18);
            ctx.stroke();
          }
        }

        // 3. Update & draw billowing drift smoke + exhaust backfire sparks
        const nextSmoke: SmokeParticle[] = [];
        for (const p of smokeRef.current) {
          p.x += p.vx;
          p.y += p.vy;
          p.vx *= 0.96;
          p.vy *= 0.96;
          p.radius += p.grow;
          p.alpha -= p.fade;
          if (p.alpha <= 0.01) continue;

          if (p.isSpark) {
            ctx.fillStyle = p.color || `rgba(255, 165, 45, ${p.alpha})`;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
            ctx.fill();
          } else {
            const grad = ctx.createRadialGradient(p.x, p.y, 1, p.x, p.y, p.radius);
            grad.addColorStop(0, `rgba(235, 240, 248, ${p.alpha * 0.55})`);
            grad.addColorStop(0.6, `rgba(205, 215, 230, ${p.alpha * 0.25})`);
            grad.addColorStop(1, 'rgba(200, 210, 225, 0)');
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
            ctx.fill();
          }
          nextSmoke.push(p);
        }
        smokeRef.current = nextSmoke;

        // 4. Advance & draw every active AE86 inertia drift run
        const activeRuns: DriftRun[] = [];
        const carScale = Math.max(0.85, Math.min(1.18, W / 950));

        for (const run of runsRef.current) {
          const t = (ts - run.startedAt) / run.durationMs;
          if (t >= 1) continue;
          activeRuns.push(run);

          // Smooth continuous S-curve touge trajectory across the chat column!
          const evalPos = (u: number) => ({
            x: -130 + (W + 280) * u,
            y: H * 0.56 - H * 0.14 * (u - 0.5) - Math.sin(u * Math.PI * 2) * (H * 0.17),
          });
          const p0 = evalPos(t);
          const p1 = evalPos(Math.min(1, t + 0.004));
          const x = p0.x;
          const arcY = p0.y;
          const travelAngle = Math.atan2(p1.y - p0.y, p1.x - p0.x);

          // Physically accurate, 100% continuous S-curve weight transfer (ZERO snap!):
          // Crest 1 (t≈0.25): nose points inward (+), rear swings wide outside (-Y)
          // Inflection (t=0.50): smooth weight transfer cleanly through 0°
          // Trough 2 (t≈0.75): nose points inward (-), rear swings wide outside (+Y)
          const envelope = Math.pow(Math.sin(t * Math.PI), 0.45);
          const slipRad = Math.sin(t * Math.PI * 2) * envelope * 0.86;
          const driftStrength = Math.abs(slipRad) / 0.86;
          const carAngle = travelAngle + slipRad;
          const counterSteer = -slipRad * 0.68; // Front wheels counter-steering into the slide!

          // Compute exact world positions of rear-left and rear-right tires
          const cosA = Math.cos(carAngle);
          const sinA = Math.sin(carAngle);
          const localToWorld = (lx: number, ly: number) => ({
            x: x + (lx * cosA - ly * sinA) * carScale,
            y: arcY + (lx * sinA + ly * cosA) * carScale,
          });
          const rearL = localToWorld(-39, -24);
          const rearR = localToWorld(-39, 24);
          const exhaust = localToWorld(-63, 14);

          const isSliding = driftStrength > 0.2;
          if (isSliding && run.prevRearLeft && run.prevRearRight) {
            skidsRef.current.push(
              { x1: run.prevRearLeft.x, y1: run.prevRearLeft.y, x2: rearL.x, y2: rearL.y, alpha: 0.92 * driftStrength },
              { x1: run.prevRearRight.x, y1: run.prevRearRight.y, x2: rearR.x, y2: rearR.y, alpha: 0.92 * driftStrength }
            );

            // Spawn thick billowing tire smoke from both rear wheels
            for (const wheel of [rearL, rearR]) {
              for (let s = 0; s < 2; s++) {
                smokeRef.current.push({
                  x: wheel.x + (Math.random() - 0.5) * 8,
                  y: wheel.y + (Math.random() - 0.5) * 8,
                  vx: -Math.cos(travelAngle) * (1.2 + Math.random() * 1.4) + (Math.random() - 0.5) * 1.2,
                  vy: -Math.sin(travelAngle) * (1.2 + Math.random() * 1.4) + (Math.random() - 0.5) * 1.2,
                  radius: 10 + Math.random() * 8,
                  alpha: 0.72 * driftStrength,
                  grow: 0.95 + Math.random() * 0.6,
                  fade: 0.017 + Math.random() * 0.008,
                });
              }
            }
          }

          // Orange-amber exhaust backfire pop right during the smooth apex weight transfer!
          if ((t > 0.46 && t < 0.55) || (t > 0.84 && t < 0.90)) {
            if (ts - run.lastBackfireAt > 110) {
              run.lastBackfireAt = ts;
              for (let f = 0; f < 5; f++) {
                smokeRef.current.push({
                  x: exhaust.x,
                  y: exhaust.y,
                  vx: -cosA * (4 + Math.random() * 4) + (Math.random() - 0.5) * 2,
                  vy: -sinA * (4 + Math.random() * 4) + (Math.random() - 0.5) * 2,
                  radius: 3 + Math.random() * 3.5,
                  alpha: 0.95,
                  grow: 0.25,
                  fade: 0.09,
                  isSpark: true,
                  color: f % 2 === 0 ? 'rgba(255, 190, 50, 0.95)' : 'rgba(255, 95, 25, 0.95)',
                });
              }
            }
          }

          run.prevRearLeft = rearL;
          run.prevRearRight = rearR;

          drawPandaAE86(ctx, x, arcY, carAngle, carScale, driftStrength, counterSteer);
        }
        runsRef.current = activeRuns;

        // 5. Initial D manga callout ("慣性ドリフト!!" / "KANSEI DORIFTO!!")
        if (activeBannerRem > 0) {
          const elapsed = 3800 - activeBannerRem;
          const fadeIn = Math.min(1, elapsed / 180);
          const fadeOut = Math.min(1, activeBannerRem / 480);
          const a = fadeIn * fadeOut;

          ctx.save();
          ctx.translate(W * 0.5, H * 0.19);
          ctx.rotate(-0.04);
          ctx.textAlign = 'center';

          ctx.font = 'italic 900 34px "Segoe UI", Impact, sans-serif';
          ctx.lineWidth = 6;
          ctx.strokeStyle = `rgba(8, 10, 16, ${a * 0.9})`;
          ctx.fillStyle = `rgba(255, 255, 255, ${a})`;
          ctx.strokeText('KANSEI DORIFTO!!', 0, 0);
          ctx.fillText('KANSEI DORIFTO!!', 0, 0);

          ctx.font = 'italic 800 15px "Segoe UI", sans-serif';
          ctx.lineWidth = 4;
          ctx.strokeText('慣性ドリフト  ·  ギャアアア!!', 0, 24);
          ctx.fillStyle = `rgba(56, 189, 248, ${a})`;
          ctx.fillText('慣性ドリフト  ·  ギャアアア!!', 0, 24);
          ctx.restore();
        }

        ctx.restore();

        if (
          runsRef.current.length > 0 ||
          smokeRef.current.length > 0 ||
          skidsRef.current.length > 0 ||
          bannerUntilRef.current > ts
        ) {
          rafRef.current = requestAnimationFrame(tick);
        } else {
          // Shrinking the canvas clears it and frees its full-window backing store until the next run
          canvas.width = 0;
          canvas.height = 0;
          rafRef.current = null;
        }
      };

      rafRef.current = requestAnimationFrame(tick);
    };

    startLoop();
  }, [triggerId]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className="absolute inset-0 w-full h-full pointer-events-none z-30"
      aria-hidden="true"
    />
  );
};

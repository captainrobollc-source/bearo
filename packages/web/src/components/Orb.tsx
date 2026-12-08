import { useId } from 'react';
import { AnimatePresence, motion, useAnimationFrame, useMotionValue, useReducedMotion } from 'framer-motion';
import type { OrbState } from '@dot/shared';

const AMBER = '#F59E0B';

const CORE = '#FFF3B0';
const GOLD = '#FFD54A';
const EDGE = '#F9A825';
const RAY_LONG = '#F59E0B';
const RAY_SHORT = '#FCC93A';

/** One ray pointing up from the centre: a curved spike from the disc's edge out to `len`. */
const rayPath = (len: number, w: number) => {
  const mid = -(26 + len) / 2;
  return `M${50 - w} 24 Q${50 - w * 0.55} ${50 + mid} 50 ${50 - len} Q${50 + w * 0.55} ${50 + mid} ${50 + w} 24 Z`;
};
const RAYS = Array.from({ length: 12 }, (_, i) => ({ angle: i * 30, long: i % 2 === 0 }));

const box = { transformBox: 'fill-box', transformOrigin: 'center' } as const;

/**
 * Clara's avatar: a warm morning sun.
 *   idle     — rays turn slowly, the sun breathes
 *   working  — rays spin, the centre shimmers
 *   waiting  — amber glow, rays pulse (approval / takeover pending)
 *   paused / offline — rays drawn in, dimmed (offline is also greyed out)
 *
 * `size` keeps the old orb's scale: the avatar occupies a `size × 2.6` square.
 */
export function Orb({
  state,
  size = 14,
  paused = false,
  offline = false,
}: {
  state: OrbState;
  size?: number;
  paused?: boolean;
  offline?: boolean;
}) {
  const reduce = !!useReducedMotion();
  const uid = useId().replace(/:/g, '');
  const effective: OrbState | 'offline' = offline ? 'offline' : state;
  const asleep = offline || paused;
  const working = effective === 'working' && !paused;
  const waiting = effective === 'waiting' && !paused;
  const px = size * 2.6;
  const detailed = px >= 30;

  const label = offline ? 'Daemon offline' : paused ? 'Paused' : working ? 'Working' : waiting ? 'Waiting on you' : 'Idle';

  const loop = (duration: number) => (reduce ? { duration: 0.2 } : { duration, repeat: Infinity, ease: 'easeInOut' as const });
  // The rays' turn is driven frame by frame: a running animation ignores a new speed, so starting work wouldn't spin them up.
  const turn = useMotionValue(0);
  const turnSecs = reduce || asleep ? 0 : working ? 7 : 60;
  useAnimationFrame((_, delta) => {
    if (turnSecs) turn.set((turn.get() + (Math.min(delta, 100) / 1000) * (360 / turnSecs)) % 360);
  });

  return (
    <span
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: px, height: px, filter: offline ? 'grayscale(1)' : undefined, opacity: offline ? 0.55 : paused ? 0.7 : 1 }}
      role="img"
      aria-label={label}
      title={label}
    >
      <AnimatePresence>
        {waiting && (
          <motion.span
            key="halo"
            className="absolute rounded-full"
            style={{ inset: -px * 0.08, background: `radial-gradient(circle, ${AMBER}66 0%, ${AMBER}26 48%, transparent 70%)` }}
            initial={{ opacity: 0, scale: 0.7 }}
            animate={reduce ? { opacity: 0.9, scale: 1 } : { opacity: [0.6, 1, 0.6], scale: [0.94, 1.06, 0.94] }}
            exit={{ opacity: 0, scale: 0.7, transition: { duration: 0.25 } }}
            transition={loop(2.4)}
          />
        )}
      </AnimatePresence>

      <svg viewBox="0 0 100 100" width={px} height={px} className="relative overflow-visible" aria-hidden>
        <defs>
          <radialGradient id={`sun-${uid}`} cx="42%" cy="38%" r="70%">
            <stop offset="0%" stopColor={CORE} />
            <stop offset="55%" stopColor={GOLD} />
            <stop offset="100%" stopColor={EDGE} />
          </radialGradient>
          <radialGradient id={`glow-${uid}`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#FFFBE6" stopOpacity={0.95} />
            <stop offset="100%" stopColor="#FFFBE6" stopOpacity={0} />
          </radialGradient>
        </defs>

        {/* whole sun: breathing */}
        <motion.g style={box} animate={reduce ? { scale: 1 } : { scale: [1, asleep ? 1.01 : 1.025, 1] }} transition={loop(asleep ? 5.5 : 4.2)}>
          {/* rays: turning slowly, spinning while working, pulsing while waiting, drawn in while asleep */}
          <motion.g style={box} animate={{ scale: asleep ? 0.82 : 1 }} transition={{ duration: 0.5 }}>
            <motion.g style={{ ...box, rotate: turn }}>
              <motion.g style={box} animate={waiting && !reduce ? { scale: [1, 1.08, 1] } : { scale: 1 }} transition={waiting ? loop(1.2) : { duration: 0.3 }}>
                {RAYS.map(({ angle, long }) => (
                  <path
                    key={angle}
                    d={long ? rayPath(47, 4.6) : rayPath(39.5, 3.6)}
                    fill={long ? RAY_LONG : RAY_SHORT}
                    stroke={long ? RAY_LONG : RAY_SHORT}
                    strokeWidth={1.6}
                    strokeLinejoin="round"
                    transform={`rotate(${angle} 50 50)`}
                  />
                ))}
              </motion.g>
            </motion.g>
          </motion.g>

          {/* disc */}
          <circle cx={50} cy={50} r={28} fill={`url(#sun-${uid})`} />
          {detailed && <ellipse cx={40} cy={36} rx={9} ry={5} fill="#fff" opacity={0.35} transform="rotate(-25 40 36)" />}

          {/* the centre shimmers while she works */}
          <AnimatePresence>
            {working && !reduce && (
              <motion.circle
                key="shimmer"
                cx={50}
                cy={50}
                r={20}
                fill={`url(#glow-${uid})`}
                style={box}
                initial={{ opacity: 0 }}
                animate={{ opacity: [0.25, 0.8, 0.25], scale: [0.85, 1.1, 0.85] }}
                exit={{ opacity: 0, transition: { duration: 0.3 } }}
                transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
              />
            )}
          </AnimatePresence>
        </motion.g>
      </svg>
    </span>
  );
}

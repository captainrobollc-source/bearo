import { useEffect, useId, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import type { OrbState } from '@dot/shared';

const AMBER = '#F59E0B';

const FUR = '#A06A45';
const FUR_DARK = '#7E4E30';
const FUR_LIGHT = '#B9825A';
const EAR_INNER = '#E5AD8C';
const MUZZLE = '#EED3B1';
const INK = '#2E1C12';
const BLUSH = '#F2907E';

/** Random natural blinking (2.5–6s apart). */
function useBlink(enabled: boolean) {
  const [closed, setClosed] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let t: ReturnType<typeof setTimeout>;
    const loop = () => {
      t = setTimeout(() => {
        setClosed(true);
        t = setTimeout(() => {
          setClosed(false);
          loop();
        }, 130);
      }, 2500 + Math.random() * 3500);
    };
    loop();
    return () => clearTimeout(t);
  }, [enabled]);
  return closed;
}

const box = { transformBox: 'fill-box', transformOrigin: 'center' } as const;

/**
 * Bearo's avatar: a small brown bear.
 *   idle     — slow breathing and blinking
 *   working  — gentle bob, ears twitching, eyes scanning
 *   waiting  — warm amber glow, head tilt, raised brows and a waving paw (approval / takeover pending)
 *   paused / offline — asleep (offline is also greyed out)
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
  const blink = useBlink(!reduce && !asleep);

  const label = offline ? 'Daemon offline' : paused ? 'Paused' : working ? 'Working' : waiting ? 'Waiting on you' : 'Idle';

  const loop = (duration: number, extra: object = {}) => (reduce ? { duration: 0.2 } : { duration, repeat: Infinity, ease: 'easeInOut' as const, ...extra });

  return (
    <span
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: px, height: px, filter: offline ? 'grayscale(1)' : undefined, opacity: offline ? 0.55 : paused ? 0.8 : 1 }}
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
          <radialGradient id={`fur-${uid}`} cx="40%" cy="32%" r="75%">
            <stop offset="0%" stopColor={FUR_LIGHT} />
            <stop offset="62%" stopColor={FUR} />
            <stop offset="100%" stopColor={FUR_DARK} />
          </radialGradient>
        </defs>

        {/* whole bear: breathing / bobbing / tilting */}
        <motion.g
          style={{ transformBox: 'fill-box', transformOrigin: '50% 90%' }}
          animate={
            reduce
              ? { y: 0, rotate: 0, scaleY: 1 }
              : working
                ? { y: [0, -3, 0], rotate: 0, scaleY: 1 }
                : waiting
                  ? { y: 0, rotate: [-6, 6, -6], scaleY: 1 }
                  : { y: 0, rotate: 0, scaleY: [1, asleep ? 1.015 : 1.03, 1] }
          }
          transition={working ? loop(0.9) : waiting ? loop(2.6) : loop(asleep ? 5.5 : 4.2)}
        >
          {/* ears */}
          {[
            { cx: 23, dir: -1 },
            { cx: 77, dir: 1 },
          ].map(({ cx, dir }, i) => (
            <motion.g
              key={cx}
              style={{ ...box, transformOrigin: `${dir < 0 ? '80%' : '20%'} 80%` }}
              animate={reduce ? { rotate: 0 } : working ? { rotate: [0, dir * 12, 0, 0] } : waiting ? { rotate: dir * 6 } : { rotate: 0 }}
              transition={working ? loop(1.2, { delay: i * 0.25, times: [0, 0.15, 0.3, 1] }) : { duration: 0.3 }}
            >
              <circle cx={cx} cy={27} r={15} fill={FUR_DARK} />
              <circle cx={cx} cy={27} r={8} fill={EAR_INNER} />
            </motion.g>
          ))}

          {/* head */}
          <ellipse cx={50} cy={57} rx={39} ry={36} fill={`url(#fur-${uid})`} />

          {/* cheeks */}
          {detailed && !asleep && (
            <>
              <ellipse cx={25} cy={67} rx={6} ry={3.6} fill={BLUSH} opacity={0.45} />
              <ellipse cx={75} cy={67} rx={6} ry={3.6} fill={BLUSH} opacity={0.45} />
            </>
          )}

          {/* brows (waiting) */}
          <AnimatePresence>
            {waiting && detailed && (
              <motion.g key="brows" initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 3 }} transition={{ duration: 0.2 }}>
                <path d="M30 40 q6 -5 12 -1" stroke={INK} strokeWidth={2.6} strokeLinecap="round" fill="none" />
                <path d="M58 39 q6 -4 12 1" stroke={INK} strokeWidth={2.6} strokeLinecap="round" fill="none" />
              </motion.g>
            )}
          </AnimatePresence>

          {/* eyes */}
          {asleep ? (
            <g stroke={INK} strokeWidth={3} strokeLinecap="round" fill="none">
              <path d="M30 53 q6 5 12 0" />
              <path d="M58 53 q6 5 12 0" />
            </g>
          ) : (
            <motion.g
              animate={reduce ? { x: 0 } : working ? { x: [-3, 3, 3, -3, -3] } : { x: 0 }}
              transition={working ? loop(2.6, { times: [0, 0.2, 0.5, 0.7, 1] }) : { duration: 0.3 }}
            >
              {[36, 64].map((cx) => (
                <motion.g key={cx} style={box} animate={{ scaleY: blink ? 0.12 : working ? 0.85 : 1 }} transition={{ duration: 0.07 }}>
                  <circle cx={cx} cy={52} r={waiting ? 5.4 : 5} fill={INK} />
                  {detailed && <circle cx={cx + 1.7} cy={50.2} r={1.7} fill="#fff" />}
                </motion.g>
              ))}
            </motion.g>
          )}

          {/* muzzle, nose, mouth */}
          <ellipse cx={50} cy={70} rx={18} ry={14} fill={MUZZLE} />
          <ellipse cx={50} cy={63.5} rx={7} ry={5} fill={INK} />
          {detailed && <ellipse cx={48} cy={62} rx={2} ry={1.1} fill="#fff" opacity={0.35} />}
          <path
            d={waiting ? 'M50 68 v3 M44 73 q6 5 12 0' : 'M50 68 v3.4 M43.5 73 q3.2 3.4 6.5 0 q3.3 3.4 6.5 0'}
            stroke={INK}
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </motion.g>

        {/* waving paw (waiting) */}
        <AnimatePresence>
          {waiting && detailed && (
            <motion.g
              key="paw"
              style={{ transformBox: 'fill-box', transformOrigin: '30% 100%' }}
              initial={{ opacity: 0, y: 10 }}
              animate={reduce ? { opacity: 1, y: 0 } : { opacity: 1, y: 0, rotate: [-12, 16, -12] }}
              exit={{ opacity: 0, y: 10, rotate: 0, transition: { duration: 0.2 } }}
              transition={{ opacity: { duration: 0.2 }, y: { duration: 0.25 }, rotate: loop(0.9) }}
            >
              <ellipse cx={86} cy={80} rx={10} ry={11.5} fill={FUR_DARK} />
              <ellipse cx={86} cy={83} rx={5} ry={4.2} fill={EAR_INNER} />
              {[80.5, 86, 91.5].map((x, i) => (
                <circle key={x} cx={x} cy={i === 1 ? 73.5 : 75.5} r={2.1} fill={EAR_INNER} />
              ))}
            </motion.g>
          )}
        </AnimatePresence>

        {/* sleeping "z" */}
        <AnimatePresence>
          {asleep && detailed && !reduce && (
            <motion.text
              key="z"
              x={84}
              y={22}
              fontSize={20}
              fontWeight={700}
              fill="var(--dot-muted)"
              initial={{ opacity: 0 }}
              animate={{ opacity: [0, 1, 0], y: [0, -8, -14] }}
              exit={{ opacity: 0, transition: { duration: 0.2 } }}
              transition={{ duration: 3, repeat: Infinity, ease: 'easeOut' }}
            >
              z
            </motion.text>
          )}
        </AnimatePresence>
      </svg>
    </span>
  );
}

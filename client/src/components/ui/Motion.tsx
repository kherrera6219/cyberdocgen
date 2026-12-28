import { motion, HTMLMotionProps, AnimatePresence, type Transition } from "framer-motion";
import React from "react";

/**
 * Accessible Motion Primitives
 *
 * These components wrap Framer Motion to:
 * 1. Respect prefers-reduced-motion via App-level <MotionConfig reducedMotion="user">
 * 2. Use valid numeric durations and cubic-bezier easing curves
 * 3. Provide a consistent API for common enterprise animations
 */

export const MOTION_DURATIONS = {
  fast: 0.12,
  medium: 0.2,
  slow: 0.35,
} as const;

export const MOTION_EASE_STANDARD: [number, number, number, number] = [0.2, 0.8, 0.2, 1];

// Motion variant presets
const variants = {
  fadeIn: {
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
  },
  slideUp: {
    initial: { opacity: 0, y: 10 },
    animate: { opacity: 1, y: 0 },
    exit: { opacity: 0, y: -10 },
  },
  scaleIn: {
    initial: { opacity: 0, scale: 0.95 },
    animate: { opacity: 1, scale: 1 },
    exit: { opacity: 0, scale: 0.95 },
  },
};

const defaultTransition: Transition = {
  duration: MOTION_DURATIONS.medium,
  ease: MOTION_EASE_STANDARD,
};

interface MotionProps extends HTMLMotionProps<"div"> {
  variant?: keyof typeof variants;
  children: React.ReactNode;
}

/**
 * Base Motion component with accessible defaults
 */
export const Motion = React.forwardRef<HTMLDivElement, MotionProps>(
  ({ variant = "fadeIn", children, transition: customTransition, ...props }, ref) => {
    const selectedVariant = variants[variant] || variants.fadeIn;
    return (
      <motion.div
        ref={ref}
        initial="initial"
        animate="animate"
        exit="exit"
        variants={selectedVariant}
        transition={{ ...defaultTransition, ...customTransition }}
        {...props}
      >
        {children}
      </motion.div>
    );
  }
);

Motion.displayName = "Motion";

/**
 * Animated list container
 */
export const MotionList = ({ children, ...props }: HTMLMotionProps<"div">) => (
  <motion.div
    initial="initial"
    animate="animate"
    variants={{
      animate: {
        transition: {
          staggerChildren: 0.05,
        },
      },
    }}
    {...props}
  >
    {children}
  </motion.div>
);

export { AnimatePresence };

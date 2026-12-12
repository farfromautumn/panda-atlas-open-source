import React from 'react';

interface BrandMarkProps {
  className?: string;
  tone?: 'dark' | 'light';
}

/**
 * Minimalist geometric Panda Village seal mark.
 * Uses #18181B primary ink with a subtle #18794E botanical bamboo-leaf notch.
 */
export const BrandMark: React.FC<BrandMarkProps> = ({ className = 'w-6 h-6', tone = 'dark' }) => {
  const ink = tone === 'light' ? '#FFFFFF' : '#18181B';
  const sealBg = tone === 'light' ? 'rgba(255,255,255,0.12)' : '#FFFFFF';
  const patchColor = tone === 'light' ? '#FFFFFF' : '#18181B';
  const pupilColor = tone === 'light' ? '#18181B' : '#FFFFFF';
  const leafColor = tone === 'light' ? '#4ADE80' : '#18794E';

  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect
        x="2.5"
        y="3.5"
        width="27"
        height="26"
        rx="7.5"
        fill={sealBg}
        stroke={ink}
        strokeWidth="1.75"
      />
      <circle cx="9.2" cy="7.5" r="3.2" fill={ink} />
      <circle cx="22.8" cy="7.5" r="3.2" fill={ink} />
      {tone === 'light' ? (
        <ellipse cx="16" cy="17.2" rx="8.6" ry="7.2" fill="rgba(255,255,255,0.18)" />
      ) : null}
      <ellipse
        cx="12.1"
        cy="15.8"
        rx="2.35"
        ry="3.1"
        transform="rotate(-14 12.1 15.8)"
        fill={patchColor}
      />
      <ellipse
        cx="19.9"
        cy="15.8"
        rx="2.35"
        ry="3.1"
        transform="rotate(14 19.9 15.8)"
        fill={patchColor}
      />
      <circle cx="12.3" cy="15.3" r="0.85" fill={pupilColor} />
      <circle cx="19.7" cy="15.3" r="0.85" fill={pupilColor} />
      <path d="M14.3 20.1H17.7L16 22.1L14.3 20.1Z" fill={ink} />
      <path
        d="M23.5 26.8C26.2 26.4 28.2 24.4 28.6 21.7C25.9 22.1 23.9 24.1 23.5 26.8Z"
        fill={leafColor}
      />
    </svg>
  );
};

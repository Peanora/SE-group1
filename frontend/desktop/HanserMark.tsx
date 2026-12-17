export function HanserMark({
  size = 24,
  variant = 'icon',
  className = '',
}: {
  size?: number;
  variant?: 'icon' | 'hero';
  className?: string;
}) {
  if (variant === 'hero') {
    return (
      <img
        src="/hanser-icon.png"
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        className={('hanserMark hanserMarkHero ' + className).trim()}
      />
    );
  }
  return (
    <img
      src="/hanser-icon.png"
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      className={('tf-mark hanserMark ' + className).trim()}
    />
  );
}

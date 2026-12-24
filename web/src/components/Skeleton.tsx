export interface SkeletonProps {
  readonly width?: string;
  readonly height?: string;
  readonly className?: string;
}

export function Skeleton({ width = '100%', height = '16px', className }: SkeletonProps) {
  return (
    <div
      className={`ui-skeleton${className ? ` ${className}` : ''}`}
      style={{ width, height }}
      aria-hidden="true"
    />
  );
}

import type { ComponentProps } from 'react';
import { Tooltip } from './Tooltip';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'icon';
export type ButtonSize = 'sm' | 'md';

const BASE = 'inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium transition-[background-color,color,border-color,opacity,transform] duration-fast ease-openbot active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50';

const VARIANT: Record<ButtonVariant, string> = {
  primary: 'bg-solid text-on-solid hover:bg-solid-hover',
  secondary: 'border border-strong bg-raised text-primary hover:bg-active',
  ghost: 'text-secondary hover:bg-active hover:text-primary',
  danger: 'bg-danger text-canvas hover:opacity-90',
  icon: 'text-secondary hover:bg-active hover:text-primary',
};

// Heights sit on the 4px grid: h-6 24, h-8 32; icon buttons size-6 / size-8.
const SIZE: Record<ButtonSize, string> = { sm: 'h-6 px-2 text-12', md: 'h-8 px-3 text-13' };
const ICON_SIZE: Record<ButtonSize, string> = { sm: 'size-6', md: 'size-8' };

export function buttonClass(variant: ButtonVariant = 'secondary', size: ButtonSize = 'md', extra = ''): string {
  const sizing = variant === 'icon' ? ICON_SIZE[size] : SIZE[size];
  return `${BASE} ${VARIANT[variant]} ${sizing} ${extra}`.replace(/\s+/g, ' ').trim();
}

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

/** Use for every button. Focus ring comes from the base layer in index.css. */
export function Button({ variant = 'secondary', size = 'md', className, type = 'button', ...rest }: ButtonProps) {
  return <button type={type} className={buttonClass(variant, size, className)} {...rest} />;
}

/** Icon-only button. `label` becomes aria-label and the tooltip, so it is never unnamed. */
export function IconButton({ label, size = 'md', ...rest }: Omit<ButtonProps, 'variant'> & { label: string }) {
  return (
    <Tooltip label={label}>
      <Button variant="icon" size={size} aria-label={label} {...rest} />
    </Tooltip>
  );
}

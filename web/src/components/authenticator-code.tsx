import type { ComponentProps } from "react";
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from "@/components/ui/input-otp";

export function AuthenticatorCode(
  props: Omit<ComponentProps<typeof InputOTP>, "maxLength" | "render">,
) {
  return (
    <InputOTP
      autoComplete="one-time-code"
      inputMode="numeric"
      pattern="^[0-9]*$"
      {...props}
      maxLength={6}
      containerClassName="gap-1 [&_[data-slot=input-otp-slot]]:h-11 [&_[data-slot=input-otp-slot]]:w-[min(10vw,40px)] [&_[data-slot=input-otp-slot]]:border [&_[data-slot=input-otp-slot]]:border-input [&_[data-slot=input-otp-slot][data-active=true]]:border-primary"
    >
      <InputOTPGroup className="gap-1">
        <InputOTPSlot index={0} />
        <InputOTPSlot index={1} />
        <InputOTPSlot index={2} />
      </InputOTPGroup>
      <InputOTPSeparator />
      <InputOTPGroup className="gap-1">
        <InputOTPSlot index={3} />
        <InputOTPSlot index={4} />
        <InputOTPSlot index={5} />
      </InputOTPGroup>
    </InputOTP>
  );
}

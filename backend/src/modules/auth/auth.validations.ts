import z from "zod";

export const registerUserSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(2, "Full name must be at least 2 characters")
    .max(100, "Full name must not exceed 100 characters"),

  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Invalid email address"),

  password: z
    .string()
    .trim()
    .min(8, "Password must be at least 8 characters")
    .max(10, "Password must not exceed 10 characters")
    .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
    .regex(/[^A-Za-z0-9]/, "Password must contain at least one special character"),

  role: z
      .enum(["TEACHER"], {
        message: "Role must be TEACHER.",
      })
})

//verify email schema

const verificationToken = z
  .string({ error: "Verification token is required" })
  .trim()
  .length(64, "Invalid verification token")
  .regex(/^[a-f0-9]{64}$/i, "Invalid verification token")
  .transform((v) => v.toLowerCase());

const email = z
  .string({ error: "Email is required" })
  .trim()
  .toLowerCase()
  .max(254, "Email is too long")
  .pipe(z.email("Invalid email address"));

const otp = z
  .string({ error: "Verification code is required" })
  .trim()
  .regex(/^\d{6}$/, "Verification code must be exactly 6 digits");


export const verifyEmailSchema = z
  .object({
    token: verificationToken,
  })
  .strict(); // reject unexpected params

/**
 * POST /api/auth/verify-email   { email, otp }
 * (code typed into the app)
 */
export const verifyEmailOtpBodySchema = z
  .object({
    email,
    otp,
  })
  .strict();

/**
 * POST /api/auth/resend-verification   { email }
 */
//resend verification email schema
export const resendVerificationBodySchema = z
  .object({
    email,
  })
  .strict();

export type VerifyEmailSchema = z.infer<typeof verifyEmailSchema>;
export type VerifyEmailOtpBody = z.infer<typeof verifyEmailOtpBodySchema>;
export type ResendVerificationBody = z.infer<typeof resendVerificationBodySchema>;

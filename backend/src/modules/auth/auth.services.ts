import { uploadAvatar } from "../../integrations/cloudinary/cloudinary.services.js";
import { createLogger } from "../../logger/logger.js";
import { consumeAuthTokenRepo, findEmailVerificationTokenRepo, getUserByEmailRepo, getUserByIdRepo, registerUserRepo, setAuthTokenRepo, updateUserByIdRepo } from "./auth.repository.js";
import { publicUser, registerUserInput, verifyEmailInput } from "./auth.types.js";
import { UploadApiResponse } from "cloudinary";
import { getTemporaryToken, hashPassword, hashToken } from "./auth.utils.js";
import { StoredImage } from "../../integrations/cloudinary/cloudinary.type.js";
import { prisma } from "../../db/prisma.js";
import { sendVerificationEmail } from "../../integrations/email/email.services.js";
import { Prisma } from "../../generated/prisma/client.js";
import { AppError } from "../../error/appError.js";


const logger = createLogger("authServices")

export const registerUserService = async ({
  fullName,
  email,
  password,
  role,
  fileBuffer
}: registerUserInput) => {


  let existingUser = await getUserByEmailRepo(email);

  if (existingUser) {
    if (existingUser?.emailVerifiedAt) {
      throw new AppError({
        statusCode: 409,
        code: "CONFLICT",
        message: "User already exists. Please login to continue."
      })
    }
    if (!existingUser?.emailVerifiedAt) {
      const { unHashedToken, hashedToken, tokenExpiry } = getTemporaryToken();
      try {
        await setAuthTokenRepo({
          userId: existingUser.id,
          type: "email_verification",
          hashedToken,
          tokenExpiry,
        });
      } catch (error) {
        logger.info({ error }, "Resend mail to existing user email fail.")
        throw new AppError({
          statusCode: 500,
          code: "INTERNAL_ERROR",
          message: "Internal server error."
        })
      }
      sendVerificationEmail(existingUser?.email, existingUser?.fullName, unHashedToken);
      logger.info({ userId: existingUser?.id }, "Mail sent successfully to existing user.")
      throw new AppError({
        statusCode: 409,
        code: "CONFLICT",
        message: "User already exists. Please check your email for verification link."
      })
    }
  }

  let avatarImage: StoredImage | null = null;
  if (fileBuffer) {
    avatarImage = await uploadAvatar(fileBuffer);
  }

  const { unHashedToken, hashedToken, tokenExpiry } = getTemporaryToken();
  const avatarUrl = avatarImage?.url ?? null;
  const passwordHash = await hashPassword(password);

  let user: publicUser | null;
  try {
    user = await prisma.$transaction(async (tx) => {
      const newUser = await registerUserRepo(
        {
          fullName,
          email,
          passwordHash,
          role,
          avatarUrl,
        },
        tx
      );
      await setAuthTokenRepo(
        {
          userId: newUser.id,
          type: "email_verification",
          hashedToken,
          tokenExpiry,
        },
        tx
      );
      return newUser;
    });

    logger.info({ userId: user?.id }, "User register successfully.")
  } catch (error) {
    logger.info({ error }, "User registration fail.")
    throw new AppError({
      statusCode: 500,
      code: "INTERNAL_ERROR",
      message: "Something went wrong.",
    });
  }

  sendVerificationEmail(user?.email, user?.fullName, unHashedToken);

  return user;
}


export const verifyEmailService = async ({ token }: verifyEmailInput) => {
  const hashedToken = hashToken(token);

  try {
    const verifiedUser = await prisma.$transaction(async (tx) => {
      const authToken = await findEmailVerificationTokenRepo(hashedToken, tx);
      if (!authToken) throw new AppError({
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "Invalid or expired token.",
      });

      // Single-use guard: only one concurrent request can delete the row.
      const { count } = await consumeAuthTokenRepo(authToken.id, tx);
      if (count !== 1) throw new AppError({
        statusCode: 500,
        code: "INTERNAL_ERROR",
        message: "Something went wrong.",
      });;

      return await updateUserByIdRepo(
        { id: authToken.userId, emailVerifiedAt: new Date() },
        tx,
      );
    });

    logger.info({ userId: verifiedUser.id }, "Email verified successfully.");
    return verifiedUser;
  } catch (error) {

    if (error instanceof AppError) {
      logger.warn({ statusCode: error.statusCode }, "Email verification rejected.");
      throw error;
    }

    // User was deleted between token lookup and update. The transaction has rolled back.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      logger.warn({ code: error.code }, "Email verification: user no longer exists.");
      throw new AppError({
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "Invalid or expired token.",
      });
    }

    logger.error({ err: error }, "Email verification failed.");
    throw new AppError({
      statusCode: 500,
      code: "INTERNAL_ERROR",
      message: "Something went wrong.",
    });
  }
};

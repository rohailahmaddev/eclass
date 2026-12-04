import { ApiError } from "../../error/apiError.js";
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


const logger = createLogger("authServices")

export const registerUserService = async ({
  fullName,
  email,
  password,
  role,
  fileBuffer
}:registerUserInput) => {


  let existingUser = await getUserByEmailRepo(email);

  if(existingUser) {
    if(existingUser?.emailVerifiedAt){
      throw new ApiError(409, "User already exist. Please login.")
    }
    if(!existingUser?.emailVerifiedAt){
      const { unHashedToken, hashedToken, tokenExpiry } = getTemporaryToken();
      try {
        await setAuthTokenRepo({
          userId: existingUser.id,
          type: "email_verification",
          hashedToken,
          tokenExpiry,
        });
      } catch (error) {
        logger.info({error} ,"Resend mail to existing user email fail.")
        throw new ApiError(500, "Internal server error.")
      }
      sendVerificationEmail(existingUser?.email, existingUser?.fullName, unHashedToken);
      logger.info({userId:existingUser?.id} ,"Mail sent successfully to existing user.")
      throw new ApiError(409, "User already. Please check your email for verification link.")
    }
  }

  let avatarImage : StoredImage | null = null;
  if(fileBuffer){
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

    logger.info({userId:user?.id} ,"User register successfully.")
  } catch (error) {
    logger.info({error} ,"User registration fail.")
    throw new ApiError(500,"Something went wrong.");
  }

  sendVerificationEmail(user?.email, user?.fullName, unHashedToken);

  return user;
}


export const verifyEmailService = async ({ token }: verifyEmailInput) => {
  const hashedToken = hashToken(token);

  try {
    const verifiedUser = await prisma.$transaction(async (tx) => {
      const authToken = await findEmailVerificationTokenRepo(hashedToken, tx);
      if (!authToken) throw new ApiError(400, "Invalid or expired token.");

      // Single-use guard: only one concurrent request can delete the row.
      const { count } = await consumeAuthTokenRepo(authToken.id, tx);
      if (count !== 1) throw new ApiError(400, "Invalid or expired token.");

      return await updateUserByIdRepo(
        { id: authToken.userId, emailVerifiedAt: new Date() },
        tx,
      );
    });

    logger.info({ userId: verifiedUser.id }, "Email verified successfully.");
    return verifiedUser;
  } catch (error) {

    if (error instanceof ApiError) {
      logger.warn({ statusCode: error.statusCode }, "Email verification rejected.");
      throw error;
    }

    // User was deleted between token lookup and update. The transaction has rolled back.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      logger.warn({ code: error.code }, "Email verification: user no longer exists.");
      throw new ApiError(400, "Invalid or expired token.");
    }

    logger.error({ err: error }, "Email verification failed.");
    throw new ApiError(500, "Something went wrong.");
  }
};

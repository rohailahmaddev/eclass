import { prisma } from "../../db/prisma.js";
import { AuthDbClient, createAuthToken, CreateUserInput, publicUser, updateVerifyEmailUserInput } from "./auth.types.js";

export const registerUserRepo = async ({fullName, email, passwordHash, role, avatarUrl = null}: CreateUserInput, tx: AuthDbClient = prisma) : Promise<publicUser> => {
  return await tx.user.create({
    data:{
      fullName:fullName,
      email:email,
      passwordHash:passwordHash,
      role:role,
      avatarUrl:avatarUrl
    },
    select:{
      id:true,
      email:true,
      fullName:true,
      role : true,
    }
  })
}

export const getUserByEmailRepo = async (email: string) => {
  return await prisma.user.findUnique({
    where: { email: email }
  })
}

export const getUserByIdRepo = async (id: string, tx: AuthDbClient = prisma) => {
  return await tx.user.findUnique({
    where: { id: id }
  })
}


export const setAuthTokenRepo = async ( { userId , type, hashedToken, tokenExpiry} : createAuthToken, tx: AuthDbClient = prisma) => {
  return await tx.authToken.create({
    data:{
      userId:userId,
      type:type,
      tokenHash:hashedToken,
      expiresAt:tokenExpiry
    }
  })
}

export const findEmailVerificationTokenRepo = async (
  hashedToken: string,
  tx: AuthDbClient = prisma,
) => {
  return await tx.authToken.findFirst({
    where: {
      tokenHash: hashedToken,
      type: "email_verification",
      expiresAt: { gt: new Date() },
    },
    select: { id: true, userId: true },
  });
};

export const consumeAuthTokenRepo = async (id: string, tx: AuthDbClient = prisma) => {
  return await tx.authToken.deleteMany({ where: { id } });
};

export const updateUserByIdRepo = async (
  { id, emailVerifiedAt }: updateVerifyEmailUserInput,
  tx: AuthDbClient = prisma,
) => {
  return await tx.user.update({
    where: { id },
    data: { emailVerifiedAt },
    select: { id: true, email: true, fullName: true, role: true },
  });
};


import Router from "express"
import { registerController, verifyEmailController } from "./auth.controllers.js";
import { validate } from "../../middlewares/validate.middleware.js";
import { registerUserSchema, verifyEmailSchema } from "./auth.validations.js";
import { avatarUpload } from "../../middlewares/upload.middleware.js";
import { idempotent } from "../../middlewares/idempotency.middleware.js";

const router = Router ();

router.route("/register").post(
  ...avatarUpload,
  validate(registerUserSchema),
  registerController
)

router.route("/verify-email/:token").post(
  validate(verifyEmailSchema, "params"),
  verifyEmailController
)

export default router;

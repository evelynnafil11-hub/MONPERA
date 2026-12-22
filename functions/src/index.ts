import { getAuth } from "firebase-admin/auth";
import { initializeApp } from "firebase-admin/app";
import { setGlobalOptions } from "firebase-functions/v2";
import { HttpsError, onCall } from "firebase-functions/v2/https";

initializeApp();
setGlobalOptions({ region: "asia-southeast2", maxInstances: 3 });

const ADMIN_UID = "3cwOlQMch4Q6wQHhTjyDGRh4sSA3";
const USERS_PER_PAGE = 100;

function assertAdmin(uid: string | undefined) {
  if (!uid) {
    throw new HttpsError("unauthenticated", "Silakan login terlebih dahulu.");
  }
  if (uid !== ADMIN_UID) {
    throw new HttpsError("permission-denied", "Hanya Admin yang dapat mengelola akun.");
  }
}

function requiredString(value: unknown, field: string) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpsError("invalid-argument", `${field} wajib diisi.`);
  }
  return value.trim();
}

export const adminListUsers = onCall<{ pageToken?: string }>(async (request) => {
  assertAdmin(request.auth?.uid);
  const pageToken = request.data?.pageToken;
  if (pageToken !== undefined && typeof pageToken !== "string") {
    throw new HttpsError("invalid-argument", "Token halaman tidak valid.");
  }

  const result = await getAuth().listUsers(USERS_PER_PAGE, pageToken);
  return {
    users: result.users.map((user) => ({
      uid: user.uid,
      email: user.email ?? null,
      displayName: user.displayName ?? null,
      disabled: user.disabled,
      createdAt: user.metadata.creationTime ?? null,
      lastSignInAt: user.metadata.lastSignInTime ?? null,
    })),
    nextPageToken: result.pageToken ?? null,
  };
});

export const adminCreateUser = onCall<{
  email: string;
  displayName?: string;
}>(async (request) => {
  assertAdmin(request.auth?.uid);
  const email = requiredString(request.data?.email, "Email").toLocaleLowerCase("en-US");
  const displayName =
    typeof request.data?.displayName === "string" ? request.data.displayName.trim() : "";
  if (email.length > 254) {
    throw new HttpsError("invalid-argument", "Email terlalu panjang.");
  }
  if (displayName.length > 100) {
    throw new HttpsError("invalid-argument", "Nama maksimal 100 karakter.");
  }

  try {
    const user = await getAuth().createUser({
      email,
      ...(displayName ? { displayName } : {}),
      emailVerified: false,
      disabled: false,
    });
    return { uid: user.uid, email: user.email ?? email };
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "auth/email-already-exists"
    ) {
      throw new HttpsError("already-exists", "Email tersebut sudah terdaftar.");
    }
    throw error;
  }
});

export const adminSetUserDisabled = onCall<{
  uid: string;
  disabled: boolean;
}>(async (request) => {
  assertAdmin(request.auth?.uid);
  const uid = requiredString(request.data?.uid, "UID");
  const disabled = request.data?.disabled;
  if (typeof disabled !== "boolean") {
    throw new HttpsError("invalid-argument", "Status akun tidak valid.");
  }
  if (uid === ADMIN_UID) {
    throw new HttpsError("failed-precondition", "Akun Admin utama tidak dapat dinonaktifkan.");
  }

  const auth = getAuth();
  await auth.updateUser(uid, { disabled });
  if (disabled) {
    await auth.revokeRefreshTokens(uid);
  }
  return { uid, disabled };
});

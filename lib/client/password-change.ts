import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@/lib/auth/password-rules';

/** Anchor of the password form in the user center, linked from the account menu. */
export const PASSWORD_PANEL_ID = 'change-password';
export const PASSWORD_PANEL_HREF = `/account#${PASSWORD_PANEL_ID}`;

export interface PasswordChangeInput {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export interface ChangePasswordError {
  code?: string;
  message?: string;
  status?: number;
  retryAfterSeconds?: number;
}

/** Checks the form with the same rules as the server, so most mistakes never reach it. */
export function validatePasswordChangeInput(input: PasswordChangeInput): string | null {
  if (!input.currentPassword) return '请输入当前密码';
  if ([input.currentPassword, input.newPassword, input.confirmPassword].some((value) => value.includes('\0'))) {
    return '密码不能包含空字符';
  }
  if (input.newPassword.length < MIN_PASSWORD_LENGTH) return `新密码至少 ${MIN_PASSWORD_LENGTH} 位`;
  if (input.newPassword.length > MAX_PASSWORD_LENGTH) return `新密码不能超过 ${MAX_PASSWORD_LENGTH} 位`;
  if (input.newPassword === input.currentPassword) return '新密码不能和当前密码相同';
  if (input.confirmPassword !== input.newPassword) return '两次输入的新密码不一致';
  return null;
}

/** True when the account has no local password, as with accounts created by single sign-on. */
export const isMissingLocalPassword = (error: ChangePasswordError) => error.code === 'CREDENTIAL_ACCOUNT_NOT_FOUND';

export function changePasswordErrorText(error: ChangePasswordError): string {
  if (error.status === 429) {
    return error.retryAfterSeconds ? `尝试次数过多，请等 ${error.retryAfterSeconds} 秒后再试` : '尝试次数过多，请稍后再试';
  }
  if (error.status === 401) return '登录已过期，请重新登录';
  switch (error.code) {
    case 'INVALID_PASSWORD':
      return '当前密码不正确';
    case 'PASSWORD_TOO_SHORT':
      return `新密码至少 ${MIN_PASSWORD_LENGTH} 位`;
    case 'PASSWORD_TOO_LONG':
      return `密码不能超过 ${MAX_PASSWORD_LENGTH} 位`;
    case 'CREDENTIAL_ACCOUNT_NOT_FOUND':
      return '这个账号没有本站密码';
    default:
      return '修改密码失败，请稍后再试';
  }
}

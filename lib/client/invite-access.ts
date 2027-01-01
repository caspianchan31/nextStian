export function describeSpaceAccess(access: 'viewer' | 'editor', space: string): string {
  return access === 'viewer'
    ? `能阅读、搜索和评论 ${space} 空间的页面，不能新建、修改或删除页面。`
    : `能阅读和评论 ${space} 空间的页面，也能新建、修改、移动和删除页面。`;
}

export const INVITE_ACCESS_TEXT = {
  viewer: {
    label: '读者',
    description: describeSpaceAccess('viewer', 'main'),
  },
  editor: {
    label: '编辑者',
    description: describeSpaceAccess('editor', 'main'),
  },
  admin: {
    label: '管理员',
    description: '能编辑和管理 main 空间，还能邀请新成员、管理成员账号。',
  },
} as const;

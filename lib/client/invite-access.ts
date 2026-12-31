export const INVITE_ACCESS_TEXT = {
  viewer: {
    label: '只读',
    description: '能阅读、搜索和评论 main 空间的页面，不能新建、修改或删除页面。',
  },
  editor: {
    label: '可编辑',
    description: '能阅读和评论 main 空间的页面，也能新建、修改、移动和删除页面。',
  },
  admin: {
    label: '管理员',
    description: '能编辑和管理 main 空间，还能邀请新成员、管理成员账号。',
  },
} as const;

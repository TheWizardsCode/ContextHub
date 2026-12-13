/**
 * Core types for the Worklog system
 *
 * Re-exported from @worklog/shared for backward compatibility.
 */
export {
  type WorkItemStatus,
  type WorkItemPriority,
  type WorkItemRiskLevel,
  type WorkItemEffortLevel,
  type AuditResult,
  type AuditWaiver,
  type WorkItemDependency,
  type WorkItem,
  type CreateWorkItemInput,
  type UpdateWorkItemInput,
  type WorkItemQuery,
  type EmbeddingConfig,
  type LlmConfig,
  type InterviewConfig,
  type WorklogConfig,
  type Comment,
  type DependencyEdge,
  type CreateCommentInput,
  type UpdateCommentInput,
  type AcceptanceCriterion,
  type AcceptanceCriterionStatus,
  type CreateAcceptanceCriterionInput,
  type UpdateAcceptanceCriterionInput,
  type ConflictFieldDetail,
  type ConflictDetail,
  type NextWorkItemResult,
  type ForeignDependencyState,
  type ForeignDependencyView,
  type ChildReadinessView,
  type ShowJsonOutput,
  type DemotedParent,
  type RevertedItem,
} from '@worklog/shared/types';

import { ValidatorConstraint, type ValidatorConstraintInterface, type ValidationArguments } from 'class-validator';
import { findAdminWorkflowShapeIssues } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.helpers';

/** Rejects a malformed adminWorkflow (inactive entries too). Per-form From/To limits are applied only when read. */
@ValidatorConstraint({ name: 'adminWorkflowShape', async: false })
export class AdminWorkflowShapeConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return findAdminWorkflowShapeIssues(value).length === 0;
  }

  defaultMessage(args: ValidationArguments): string {
    return `adminWorkflow is invalid: ${findAdminWorkflowShapeIssues(args.value).join('; ')}`;
  }
}

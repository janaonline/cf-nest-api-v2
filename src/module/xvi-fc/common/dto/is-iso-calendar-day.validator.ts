import { registerDecorator, ValidationArguments, ValidationOptions } from 'class-validator';
import { parseIsoCalendarDay } from 'src/module/xvi-fc/common/utils/row-expiry.util';

/** A real calendar day as "YYYY-MM-DD". The shape alone lets 2027-02-30 (read as 2 March) and 2026-99-99 through. */
export function IsIsoCalendarDay(validationOptions?: ValidationOptions): PropertyDecorator {
  return (object: object, propertyName: string | symbol) => {
    registerDecorator({
      name: 'isIsoCalendarDay',
      target: object.constructor,
      propertyName: String(propertyName),
      options: validationOptions,
      validator: {
        validate: (value: unknown) => typeof value === 'string' && parseIsoCalendarDay(value) !== null,
        defaultMessage: (args: ValidationArguments) => `${args.property} must be a date like 2026-12-29.`,
      },
    });
  };
}

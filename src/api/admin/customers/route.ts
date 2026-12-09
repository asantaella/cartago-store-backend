import type { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import { registerOverriddenValidators, validator } from "@medusajs/medusa";
import { AdminGetCustomersParams } from "@medusajs/medusa/dist/api/routes/admin/customers/list-customers";
import {
  AdminPostCustomersCustomerReq as MedusaAdminPostCustomersCustomerReq,
} from "@medusajs/medusa/dist/api/routes/admin/customers/update-customer";
import { CustomerRepository } from "@medusajs/medusa/dist/repositories/customer";
import { buildQuery } from "@medusajs/medusa/dist/utils/build-query";
import { isDefined } from "medusa-core-utils";
import { omit, pickBy } from "lodash";
import { In, ILike, Raw } from "typeorm";
import { IsBoolean, IsOptional, IsString } from "class-validator";
import { Transform } from "class-transformer";

const parseBooleanValue = ({ value }: { value: unknown }): unknown => {
  if (value === "true") {
    return true;
  }

  if (value === "false") {
    return false;
  }

  return value;
};

class AdminGetCustomersParamsWithPhone extends AdminGetCustomersParams {
  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @Transform(parseBooleanValue)
  @IsBoolean()
  in_black_list?: boolean;

  @IsOptional()
  @Transform(parseBooleanValue)
  @IsBoolean()
  in_warning_list?: boolean;
}

class AdminPostCustomersCustomerReq extends MedusaAdminPostCustomersCustomerReq {
  @IsOptional()
  @Transform(parseBooleanValue)
  @IsBoolean()
  in_black_list?: boolean;

  @IsOptional()
  @Transform(parseBooleanValue)
  @IsBoolean()
  in_warning_list?: boolean;
}

registerOverriddenValidators(AdminGetCustomersParamsWithPhone);
registerOverriddenValidators(AdminPostCustomersCustomerReq);

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const validatedQuery = await validator(
    AdminGetCustomersParamsWithPhone,
    req.query
  );

  const expandFields = validatedQuery.expand
    ? validatedQuery.expand.split(",")
    : [];

  const defaultOrder: Record<string, "ASC" | "DESC"> = {
    updated_at: "DESC",
  };
  let orderBy: Record<string, "ASC" | "DESC"> | undefined = defaultOrder;
  if (validatedQuery.order) {
    const order = validatedQuery.order;
    const direction = order.startsWith("-") ? "DESC" : "ASC";
    const field = order.replace(/^-/, "");
    orderBy = { [field]: direction };
  }

  const listConfig = {
    relations: expandFields,
    skip: validatedQuery.offset,
    take: validatedQuery.limit,
    order: orderBy,
  };

  const filterableFields = omit(validatedQuery, [
    "limit",
    "offset",
    "expand",
    "fields",
    "order",
  ]);

  const q = typeof filterableFields.q === "string" ? filterableFields.q : "";
  const phone =
    typeof filterableFields.phone === "string" ? filterableFields.phone : "";

  delete filterableFields.q;
  delete filterableFields.phone;

  const query = buildQuery(
    pickBy(filterableFields, (value) => isDefined(value)),
    listConfig
  ) as any;

  if (!query.order || Object.keys(query.order).length === 0) {
    query.order = { updated_at: "DESC" };
  }

  if (query.where?.groups) {
    query.relations = query.relations ?? {};
    query.relations.groups = query.relations.groups ?? true;
    query.where.groups = {
      id: In(query.where.groups.value),
    };
  }

  const trimmedQ = q.trim();
  const trimmedPhone = phone.trim();

  if (trimmedQ) {
    const qLike = ILike(`%${trimmedQ}%`);
    const nameLike = normalizedILike(trimmedQ);
    const baseWhere = Array.isArray(query.where)
      ? query.where[0]
      : query.where ?? {};

    delete baseWhere.email;
    delete baseWhere.first_name;
    delete baseWhere.last_name;

    query.where = [
      { ...baseWhere, email: qLike },
      { ...baseWhere, first_name: nameLike },
      { ...baseWhere, last_name: nameLike },
      { ...baseWhere, phone: qLike },
    ];

    const queryWords = trimmedQ.split(/\s+/);
    for (let splitIndex = 1; splitIndex < queryWords.length; splitIndex++) {
      const firstName = queryWords.slice(0, splitIndex).join(" ");
      const lastName = queryWords.slice(splitIndex).join(" ");

      query.where.push({
        ...baseWhere,
        first_name: normalizedILike(
          firstName,
          `normalizedValueFirstName${splitIndex}`,
        ),
        last_name: normalizedILike(
          lastName,
          `normalizedValueLastName${splitIndex}`,
        ),
      });
    }
  }

  if (trimmedPhone) {
    const phoneLike = ILike(`%${trimmedPhone}%`);
    if (Array.isArray(query.where)) {
      query.where = query.where.map((whereItem) => ({
        ...whereItem,
        phone: phoneLike,
      }));
    } else {
      query.where = { ...(query.where ?? {}), phone: phoneLike };
    }
  }

  const manager = req.scope.resolve("manager");
  const customerRepo = manager.withRepository(CustomerRepository);

  const [customers, count] = await Promise.all([
    customerRepo.find(query),
    customerRepo.count(query),
  ]);

  res.status(200).json({
    customers,
    count,
    offset: validatedQuery.offset,
    limit: validatedQuery.limit,
  });
}

const ACCENTED_CHARACTERS =
  "áéíóúàèìòùâêîôûãõäëïöüçñÁÉÍÓÚÀÈÌÒÙÂÊÎÔÛÃÕÄËÏÖÜÇÑ";
const UNACCENTED_CHARACTERS =
  "aeiouaeiouaeiouaoaeioucnAEIOUAEIOUAEIOUAOAEIOUCN";

function removeAccents(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function normalizedILike(
  value: string,
  parameterName = "normalizedValue",
): ReturnType<typeof Raw> {
  const normalizedValue = removeAccents(value);

  return Raw(
    (alias) =>
      `LOWER(TRANSLATE(${alias}, '${ACCENTED_CHARACTERS}', '${UNACCENTED_CHARACTERS}')) ILIKE :${parameterName}`,
    { [parameterName]: `%${normalizedValue}%` },
  );
}

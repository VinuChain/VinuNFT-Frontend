import Joi from "joi";

const ensDomain = Joi.string().domain({ tlds: { allow: ["eth"] } });
const ethAddress = Joi.string().pattern(/^0x[a-fA-F0-9]{40}$/);

// Joi reads "1e3" as 1000 and "1e-7" as a number with no decimals. The typed
// text is checked, not the number.
const refuseExponent = (label, kind) => (value, helpers) =>
    /e/i.test(String(helpers.original))
        ? helpers.message(
              `"${label}" must be ${kind} number, without an exponent`
          )
        : value;

const quantitySchema = Joi.number()
    .integer()
    .min(1)
    .empty("")
    .custom(refuseExponent("Amount", "a whole"))
    .label("Amount");

const ADDRESS_MESSAGE = '"Address" must be a valid Ethereum name or address';

const validateRecipient = (value, helpers) => {
    if (!value) {
        return helpers.error("any.required");
    }
    const wellFormed = value.includes(".eth") ? ensDomain : ethAddress;
    if (wellFormed.validate(value).error) {
        return helpers.error("custom.address");
    }
    return value;
};

const recipient = Joi.string()
    .custom(validateRecipient)
    .messages({ "custom.address": ADDRESS_MESSAGE });

// Only the mint form has a useCustomRecipient toggle; every other form must
// apply `recipient` directly, or the "otherwise" branch accepts any string.
const _customRecipient = Joi.when("useCustomRecipient", {
    is: true,
    then: recipient,
    otherwise: Joi.string().empty(""),
});

const maxDigits = (max) => (value, helpers) => {
    const convertedValue = helpers.original + "";
    if (convertedValue.includes(".")) {
        const digitCount = convertedValue.split(".")[1].length;
        if (digitCount > max) {
            return helpers.error("number.precision", { limit: max });
        }
    }

    return value;
};

const etherValidator = (label) => (value, helpers) => {
    // parseUnits refuses `1e-7`, and counting decimals after the point misses
    // it, so an exponent is refused here with its own sentence.
    if (/e/i.test(value)) {
        return helpers.message(
            `"${label}" must be written as a plain number, without an exponent`
        );
    }

    const joiSchema = Joi.number().positive().unsafe(true).label(label);

    try {
        Joi.assert(value, joiSchema);
    } catch (e) {
        return helpers.message(e.details[0].message);
    }

    // Check the precision
    if (value.includes(".")) {
        const digitCount = value.split(".")[1].length;
        if (digitCount > 18) {
            return helpers.message(
                `"${label}" must have at most 18 decimal places after the decimal point`
            );
        }
    }

    if (value.endsWith(".")) {
        return value.slice(0, -1);
    }

    return value;
};

const mint = Joi.object().keys({
    title: Joi.string().allow("").label("Title"),
    description: Joi.string().allow("").label("Description"),
    editionSize: Joi.number()
        .integer()
        .min(1)
        .empty("")
        .custom(refuseExponent("Edition size", "a whole"))
        .required()
        .label("Edition size"),
    royaltyPercentage: Joi.number()
        .custom(refuseExponent("Royalty percentage", "a plain"))
        .custom(maxDigits(2))
        .min(0)
        .max(100)
        .empty("")
        .required()
        .label("Royalty percentage"),
    useCustomRecipient: Joi.boolean().required(),
    customRecipient: _customRecipient.label("Address"),
    // Kept in step with the Create form's own <select>. It listed text/html
    // too, and that value was the only route to an Ace editor no user could
    // select — a whole keyboard-hostile editor kept alive by schema drift.
    dataType: Joi.valid("text/plain", "text/markdown", "image").required(),
});

const transfer = Joi.object().keys({
    to: recipient
        .required()
        // A blank recipient is the same user mistake as a malformed one, so it
        // gets the same actionable sentence rather than joi's default.
        .messages({
            "string.empty": ADDRESS_MESSAGE,
            "any.required": ADDRESS_MESSAGE,
        })
        .label("Address"),
    amount: quantitySchema.required(),
});

const buy = Joi.object().keys({
    amount: quantitySchema.required(),
});

const edit = Joi.object().keys({
    amount: quantitySchema,
    price: Joi.string()
        .custom(etherValidator("Price"))
        .empty("")
        .label("Price"),
});

const list = Joi.object().keys({
    amount: quantitySchema.required(),
    price: Joi.string()
        .custom(etherValidator("Price"))
        .empty("")
        .required()
        .label("Price"),
    paymentToken: Joi.string().empty("").required().label("Payment Token"),
});

const burn = Joi.object().keys({
    amount: quantitySchema.required(),
});

export default {
    burn,
    buy,
    edit,
    list,
    mint,
    transfer,
};

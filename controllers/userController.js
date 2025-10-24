const User = require("../models/user");
const Group = require("../models/group");
const Expense = require("../models/expense");
const PaymentRequest = require("../models/paymentRequest");
const path = require("path");
const fs = require("fs");
const { s3, bucketName } = require("../uploads3");
const { DeleteObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

function getPairKey(userId1, userId2) {
  return userId1 < userId2 ? userId1 + "-" + userId2 : userId2 + "-" + userId1;
}

const getGroups = async (req, res, next) => {
  if (!req.session.user || !req.session.isLoggedIn) {
    return res.redirect("/auth/login");
  }

  try {
    // Fetch groups from DB where current user is a member
    const groups = await Group.find({ members: req.session.user._id }).populate(
      "members"
    );

    // Fetch expenses for each group and add to group object
    for (let group of groups) {
      const expenses = await Expense.find({ group: group._id });
      group.expenses = expenses;
    }

    // Generate presigned URLs for members in each group (so avatars render when objects are private)
    try {
      if (groups && groups.length > 0 && bucketName) {
        for (const group of groups) {
          if (group.members && group.members.length > 0) {
            for (const member of group.members) {
              // Prefer explicit stored key when available
              let Key = null;
              if (member && member.profilePicKey) {
                Key = member.profilePicKey;
              } else if (member && member.profilePicUrl) {
                const match = member.profilePicUrl.match(/profile-images\/.+/);
                if (match) Key = match[0];
              }

              if (Key) {
                try {
                  member.signedProfilePicUrl = await getSignedUrl(
                    s3,
                    new GetObjectCommand({ Bucket: bucketName, Key }),
                    { expiresIn: 60 }
                  );
                } catch (err) {
                  // ignore presign failures
                }
              }
            }
          }
        }
      }
    } catch (err) {
      console.warn(
        "Presign generation failed in getGroups:",
        err && err.message ? err.message : err
      );
    }

    res.render("user/groups", {
      pageTitle: "My Groups",
      isLoggedIn: true,
      user: req.session.user,
      groups: groups,
    });
  } catch (error) {
    console.error("Error fetching groups:", error);
    res.render("user/groups", {
      pageTitle: "My Groups",
      isLoggedIn: true,
      user: req.session.user,
      groups: [],
      errors: ["Failed to load groups"],
    });
  }
};

exports.getGroups = getGroups;

// Make sure you have this defined

exports.showCreateGroup = (req, res) => {
  res.render("user/create-group", {
    errors: [],
    pageTitle: "Create Group",
    isLoggedIn: req.session.isLoggedIn,
    user: req.session.user,
  });
};

exports.createGroup = async (req, res) => {
  try {
    const { groupName, groupDescription, members } = req.body;
    const memberIds = JSON.parse(members || "[]");
    if (!groupName || memberIds.length === 0) {
      return res.render("user/create-group", {
        errors: ["Group name and at least one member are required."],
      });
    }
    // Add current user to group members automatically
    if (!memberIds.includes(req.session.user._id)) {
      memberIds.push(req.session.user._id);
    }
    const group = new Group({
      name: groupName,
      description: groupDescription,
      members: memberIds,
      createdBy: req.session.user._id, // <-- Add this line
    });
    await group.save();
    res.redirect("/user/groups"); // show updated groups
  } catch (err) {
    res.render("user/create-group", {
      errors: [err.message],
      pageTitle: "Create Group",
      isLoggedIn: req.session.isLoggedIn,
      user: req.session.user,
    });
  }
};

exports.liveUserSearch = async (req, res) => {
  try {
    const q = req.query.q;
    if (!q || q.trim().length < 2) return res.json([]);
    // Match users by username/email (case-insensitive)
    const users = await User.find({
      $or: [
        { email: new RegExp(q, "i") },
        { firstName: new RegExp(q, "i") },
        { lastName: new RegExp(q, "i") },
      ],
    }).select("_id firstName lastName email profilePicUrl profilePicKey");

    // Add presigned URLs for returned users when possible
    if (users && users.length > 0 && bucketName) {
      for (const u of users) {
        let Key = null;
        if (u.profilePicKey) {
          Key = u.profilePicKey;
        } else if (u.profilePicUrl) {
          const match = u.profilePicUrl.match(/profile-images\/.+/);
          if (match) Key = match[0];
        }

        if (Key) {
          try {
            u.signedProfilePicUrl = await getSignedUrl(
              s3,
              new GetObjectCommand({ Bucket: bucketName, Key }),
              { expiresIn: 60 }
            );
          } catch (err) {
            // ignore presign failures
          }
        }
      }
    }

    res.json(users);
  } catch (err) {
    res.json([]);
  }
};

// Show group page with summary of you owe and you are owed amounts
exports.showGroupDetail = async (req, res) => {
  try {
    const groupId = req.params.groupId;
    const currentUserId = req.session.user._id.toString();

    const group = await Group.findById(groupId).populate("members");
    const expenses = await Expense.find({ group: groupId }).populate(
      "paidBy splits.user"
    );
    // Generate presigned URLs for group members and expense payers if their images are stored on S3
    try {
      if (group && group.members && bucketName) {
        for (const member of group.members) {
          let Key = null;
          if (member && member.profilePicKey) {
            Key = member.profilePicKey;
          } else if (member && member.profilePicUrl) {
            const match = member.profilePicUrl.match(/profile-images\/.+/);
            if (match) Key = match[0];
          }

          if (Key) {
            try {
              member.signedProfilePicUrl = await getSignedUrl(
                s3,
                new GetObjectCommand({ Bucket: bucketName, Key }),
                { expiresIn: 60 }
              );
            } catch (err) {
              // ignore presign failures
            }
          }
        }
      }

      if (expenses && expenses.length > 0) {
        for (const expense of expenses) {
          if (expense.paidBy) {
            let Key = null;
            if (expense.paidBy.profilePicKey) {
              Key = expense.paidBy.profilePicKey;
            } else if (expense.paidBy.profilePicUrl) {
              const match =
                expense.paidBy.profilePicUrl.match(/profile-images\/.+/);
              if (match) Key = match[0];
            }

            if (Key) {
              try {
                expense.paidBy.signedProfilePicUrl = await getSignedUrl(
                  s3,
                  new GetObjectCommand({ Bucket: bucketName, Key }),
                  { expiresIn: 60 }
                );
              } catch (err) {
                // ignore
              }
            }
          }
        }
      }
    } catch (err) {
      console.warn(
        "Presign generation failed in showGroupDetail:",
        err && err.message ? err.message : err
      );
    }
    const paymentRequestsFrom = await PaymentRequest.find({
      group: groupId,
      fromUser: currentUserId,
    });
    const paymentRequestsTo = await PaymentRequest.find({
      group: groupId,
      toUser: currentUserId,
    });

    const balances = {};

    for (const expense of expenses) {
      const payerId = expense.paidBy._id.toString();

      for (const split of expense.splits) {
        const splitUserId = split.user._id.toString();

        if (splitUserId === payerId) continue;

        const pairKey = getPairKey(payerId, splitUserId);
        if (!balances[pairKey]) balances[pairKey] = 0;

        if (payerId === currentUserId) {
          balances[pairKey] += split.amount;
        } else if (splitUserId === currentUserId) {
          balances[pairKey] -= split.amount;
        }
      }
    }

    const netAmounts = {};

    for (const pairKey in balances) {
      const [user1, user2] = pairKey.split("-");
      if (user1 === currentUserId) {
        netAmounts[user2] = (netAmounts[user2] || 0) + balances[pairKey];
      } else if (user2 === currentUserId) {
        netAmounts[user1] = (netAmounts[user1] || 0) + balances[pairKey];
      }
    }

    // Adjust balances for payments made (subtract paid amounts from netAmounts)
    const adjustPayments = (paymentRequests, isFromUser) => {
      for (const pr of paymentRequests) {
        const otherUserId = isFromUser
          ? pr.toUser.toString()
          : pr.fromUser.toString();
        if (pr.status === "paid" && netAmounts[otherUserId] !== undefined) {
          if (isFromUser) {
            // Current user paid someone else, reduce what they owe
            netAmounts[otherUserId] = Math.max(
              0,
              netAmounts[otherUserId] + pr.amount
            );
          } else {
            // Someone else paid current user, reduce what they owe to current user
            netAmounts[otherUserId] = Math.max(
              0,
              netAmounts[otherUserId] - pr.amount
            );
          }
        }
      }
    };

    adjustPayments(paymentRequestsFrom, true);
    adjustPayments(paymentRequestsTo, false);

    // Calculate amounts owed to user (positive netAmounts)
    let amountOwedToUser = 0;
    for (const key in netAmounts) {
      if (netAmounts[key] > 0) amountOwedToUser += netAmounts[key];
    }

    // Calculate amounts user owes (negative netAmounts)
    let amountUserOwes = 0;
    for (const key in netAmounts) {
      if (netAmounts[key] < 0) amountUserOwes += Math.abs(netAmounts[key]);
    }

    res.render("user/group-detail", {
      pageTitle: group.name,
      isLoggedIn: req.session.isLoggedIn,
      user: req.session.user,
      req: req,
      group,
      expenses,
      amountOwedToUser,
      amountUserOwes,
      showGroupButtons: true,
      currentGroupId: group._id,
    });
  } catch (err) {
    console.error(err);
    res.redirect("/user/groups");
  }
};

exports.showEditGroup = async (req, res) => {
  try {
    const group = await Group.findById(req.params.groupId).populate("members");
    if (!group) {
      return res.redirect("/user/groups");
    }
    // Generate presigned URLs for members' profile pictures
    try {
      if (group && group.members && bucketName) {
        for (const member of group.members) {
          let Key = null;
          if (member && member.profilePicKey) {
            Key = member.profilePicKey;
          } else if (member && member.profilePicUrl) {
            const match = member.profilePicUrl.match(/profile-images\/.+/);
            if (match) Key = match[0];
          }

          if (Key) {
            try {
              member.signedProfilePicUrl = await getSignedUrl(
                s3,
                new GetObjectCommand({ Bucket: bucketName, Key }),
                { expiresIn: 60 }
              );
            } catch (err) {
              // ignore
            }
          }
        }
      }
    } catch (err) {
      console.warn(
        "Presign generation failed in showEditGroup:",
        err && err.message ? err.message : err
      );
    }
    res.render("user/edit-group", {
      pageTitle: "Edit Group",
      isLoggedIn: req.session.isLoggedIn,
      user: req.session.user,
      group,
      errors: [],
    });
  } catch (err) {
    console.error(err);
    res.redirect("/user/groups");
  }
};

exports.editGroup = async (req, res) => {
  try {
    const groupId = req.params.groupId;
    let { members } = req.body;

    if (!members) {
      members = "[]";
    }

    const updatedMembers = JSON.parse(members);

    // Ensure current user remains a member to avoid lockout
    if (!updatedMembers.includes(req.session.user._id)) {
      updatedMembers.push(req.session.user._id);
    }

    await Group.findByIdAndUpdate(groupId, { members: updatedMembers });

    res.redirect(`/user/groups/${groupId}`);
  } catch (err) {
    console.error(err);
    // If error, re-render edit page with error
    const group = await Group.findById(req.params.groupId).populate("members");
    res.render("user/edit-group", {
      pageTitle: "Edit Group",
      isLoggedIn: req.session.isLoggedIn,
      user: req.session.user,
      group,
      errors: [err.message],
    });
  }
};

// Show add expense form
exports.showAddExpense = async (req, res) => {
  const group = await Group.findById(req.params.groupId).populate("members");
  if (!group) return res.redirect("/user/groups");

  // Redirect if group is in settlement mode
  if (group.status === "ready_to_settle") {
    return res.redirect(`/user/groups/${group._id}?error=settlement_mode`);
  }

  // Generate presigned URLs for members' profile pictures if present on S3
  try {
    if (group && group.members && bucketName) {
      for (const member of group.members) {
        let Key = null;
        if (member && member.profilePicKey) {
          Key = member.profilePicKey;
        } else if (member && member.profilePicUrl) {
          const match = member.profilePicUrl.match(/profile-images\/.+/);
          if (match) Key = match[0];
        }

        if (Key) {
          try {
            member.signedProfilePicUrl = await getSignedUrl(
              s3,
              new GetObjectCommand({ Bucket: bucketName, Key }),
              { expiresIn: 60 }
            );
          } catch (err) {
            // ignore presign failures
          }
        }
      }
    }
  } catch (err) {
    console.warn(
      "Presign generation failed in showAddExpense:",
      err && err.message ? err.message : err
    );
  }

  res.render("user/add-expense", {
    pageTitle: "Add Expense",
    isLoggedIn: req.session.isLoggedIn,
    user: req.session.user,
    group,
    errors: [],
    showGroupButtons: true,
    currentGroupId: group._id,
  });
};

// Add expense handler
exports.addExpense = async (req, res) => {
  try {
    const groupId = req.params.groupId;

    // Check if group is in settlement mode
    const group = await Group.findById(groupId);
    if (!group) {
      return res.status(404).send("Group not found");
    }

    if (group.status === "ready_to_settle") {
      return res
        .status(400)
        .send(
          "Cannot add expenses to a group that is ready to settle. Ask the group creator to reopen the session."
        );
    }

    const {
      description,
      totalAmount,
      paidBy,
      splitMembers,
      splitType,
      unequalAmounts,
    } = req.body;

    let members = Array.isArray(splitMembers) ? splitMembers : [splitMembers];

    if (!description || !totalAmount || !paidBy || members.length < 1)
      throw new Error("Fill all mandatory fields.");

    if (splitType === "unequal") {
      // Check if unequalAmounts object exists and has values for all members
      if (!unequalAmounts || typeof unequalAmounts !== "object") {
        throw new Error("Specify all unequal amounts.");
      }

      const values = [];
      let hasEmptyValues = false;

      // Check each member has a corresponding amount
      for (let memberId of members) {
        const amount = unequalAmounts[memberId];
        if (
          amount === undefined ||
          amount === null ||
          amount === "" ||
          isNaN(Number(amount))
        ) {
          hasEmptyValues = true;
          break;
        }
        values.push(Number(amount));
      }

      if (hasEmptyValues || values.length !== members.length) {
        throw new Error("Specify all unequal amounts.");
      }

      const sum = values.reduce((a, b) => a + b, 0);
      if (Math.abs(sum - Number(totalAmount)) > 0.01)
        throw new Error("Sum of amounts must match total.");
    }

    // Build splits array as per schema
    let splits = [];
    if (splitType === "unequal") {
      splits = members.map((memberId) => ({
        user: memberId,
        amount: Number(unequalAmounts[memberId]),
      }));
    } else {
      const equalShare = Number(totalAmount) / members.length;
      splits = members.map((memberId) => ({
        user: memberId,
        amount: equalShare,
      }));
    }

    // Create and save expense document
    const expense = new Expense({
      group: groupId,
      description,
      totalAmount,
      paidBy,
      splitType,
      splits,
    });

    await expense.save();

    await Group.findByIdAndUpdate(groupId, {
      $push: { expenses: expense._id },
    });

    res.redirect(`/user/groups/${groupId}`);
  } catch (err) {
    const group = await Group.findById(req.params.groupId).populate("members");
    res.render("user/add-expense", {
      pageTitle: "Add Expense",
      isLoggedIn: req.session.isLoggedIn,
      user: req.session.user,
      group,
      errors: [err.message],
      showGroupButtons: true,
      currentGroupId: req.params.groupId,
    });
  }
};

exports.showYouOwe = async (req, res) => {
  const groupId = req.params.groupId;
  const currentUserId = req.session.user._id.toString();

  const expenses = await Expense.find({ group: groupId }).populate(
    "paidBy splits.user"
  );
  const paymentRequests = await PaymentRequest.find({
    group: groupId,
    fromUser: currentUserId,
  }).populate("toUser");

  // Store net balances keyed by user pairs
  const balances = {};

  for (const expense of expenses) {
    const payerId = expense.paidBy._id.toString();

    for (const split of expense.splits) {
      const splitUserId = split.user._id.toString();

      if (splitUserId === payerId) continue; // skip if payer themselves

      const pairKey = getPairKey(payerId, splitUserId);
      if (!balances[pairKey]) balances[pairKey] = 0;

      if (payerId === currentUserId) {
        balances[pairKey] += split.amount; // you are owed
      } else if (splitUserId === currentUserId) {
        balances[pairKey] -= split.amount; // you owe whoever paid
      }
    }
  }

  // Now create map of memberId -> net amount (positive means you owe, negative means you are owed)
  const netAmounts = {};

  for (const pairKey in balances) {
    const [user1, user2] = pairKey.split("-");
    if (user1 === currentUserId) {
      netAmounts[user2] = (netAmounts[user2] || 0) + balances[pairKey];
    } else if (user2 === currentUserId) {
      netAmounts[user1] = (netAmounts[user1] || 0) + balances[pairKey];
    }
  }

  // Adjust netAmounts based on payment requests (subtract paid amounts)
  const paymentAdjustments = {};
  for (const pr of paymentRequests) {
    const toId = pr.toUser._id.toString();
    if (pr.status === "paid") {
      paymentAdjustments[toId] = (paymentAdjustments[toId] || 0) + pr.amount;
    }
  }

  for (const userId in paymentAdjustments) {
    if (netAmounts[userId] !== undefined) {
      netAmounts[userId] -= paymentAdjustments[userId];
      if (netAmounts[userId] < 0) netAmounts[userId] = 0;
    }
  }

  // Filter members where netAmounts < 0 - users you owe
  const group = await Group.findById(groupId).populate("members");
  const members = group.members.filter((m) => netAmounts[m._id.toString()] < 0);

  const amountsYouOwe = {};
  members.forEach((m) => {
    amountsYouOwe[m._id.toString()] = Math.abs(netAmounts[m._id.toString()]);
  });

  res.render("user/you-owe", {
    pageTitle: "You Owe",
    isLoggedIn: req.session.isLoggedIn,
    user: req.session.user,
    groupId,
    group,
    members,
    amountsYouOwe,
    paymentRequests,
  });
};

exports.showYouAreOwed = async (req, res) => {
  const groupId = req.params.groupId;
  const currentUserId = req.session.user._id.toString();

  const expenses = await Expense.find({ group: groupId }).populate(
    "paidBy splits.user"
  );
  const paymentRequests = await PaymentRequest.find({
    group: groupId,
    toUser: currentUserId,
  }).populate("fromUser");

  const balances = {};

  for (const expense of expenses) {
    const payerId = expense.paidBy._id.toString();

    for (const split of expense.splits) {
      const splitUserId = split.user._id.toString();
      if (splitUserId === payerId) continue;

      const pairKey = getPairKey(payerId, splitUserId);
      if (!balances[pairKey]) balances[pairKey] = 0;

      if (payerId === currentUserId) {
        balances[pairKey] += split.amount;
      } else if (splitUserId === currentUserId) {
        balances[pairKey] -= split.amount;
      }
    }
  }

  const netAmounts = {};

  for (const pairKey in balances) {
    const [user1, user2] = pairKey.split("-");
    if (user1 === currentUserId) {
      netAmounts[user2] = (netAmounts[user2] || 0) + balances[pairKey];
    } else if (user2 === currentUserId) {
      netAmounts[user1] = (netAmounts[user1] || 0) + balances[pairKey];
    }
  }

  // Adjust netAmounts based on payment requests to current user (subtract paid amounts)
  const paymentAdjustments = {};
  for (const pr of paymentRequests) {
    const fromId = pr.fromUser._id.toString();
    if (pr.status === "paid") {
      paymentAdjustments[fromId] =
        (paymentAdjustments[fromId] || 0) + pr.amount;
    }
  }

  for (const userId in paymentAdjustments) {
    if (netAmounts[userId] !== undefined) {
      netAmounts[userId] -= paymentAdjustments[userId];
      if (netAmounts[userId] < 0) netAmounts[userId] = 0;
    }
  }

  // Filter members with netAmounts > 0 -> others owe you
  const group = await Group.findById(groupId).populate("members");
  const members = group.members.filter((m) => netAmounts[m._id.toString()] > 0);

  const amountsOwed = {};
  members.forEach((m) => {
    amountsOwed[m._id.toString()] = netAmounts[m._id.toString()];
  });

  res.render("user/you-are-owed", {
    pageTitle: "You Are Owed",
    isLoggedIn: req.session.isLoggedIn,
    user: req.session.user,
    groupId,
    group,
    members,
    amountsOwed,
    paymentRequests,
  });
};

exports.showPayForm = async (req, res) => {
  const { groupId, toUserId } = req.params;
  const fromUserId = req.session.user._id.toString();

  const group = await Group.findById(groupId);
  const toUser = await User.findById(toUserId);

  // Check if group session is active
  if (group.status === "active") {
    req.session.message = {
      type: "error",
      text: 'Cannot make payments while group session is active. Wait for the session to be marked as "Ready to Settle".',
    };
    return res.redirect(`/user/groups/${groupId}/you-owe`);
  }

  // Use same balance calculation logic as other functions
  const expenses = await Expense.find({ group: groupId }).populate(
    "paidBy splits.user"
  );

  const balances = {};

  for (const expense of expenses) {
    const payerId = expense.paidBy._id.toString();

    for (const split of expense.splits) {
      const splitUserId = split.user._id.toString();

      if (splitUserId === payerId) continue;

      const pairKey = getPairKey(payerId, splitUserId);
      if (!balances[pairKey]) balances[pairKey] = 0;

      if (payerId === fromUserId) {
        balances[pairKey] += split.amount;
      } else if (splitUserId === fromUserId) {
        balances[pairKey] -= split.amount;
      }
    }
  }

  const netAmounts = {};

  for (const pairKey in balances) {
    const [user1, user2] = pairKey.split("-");
    if (user1 === fromUserId) {
      netAmounts[user2] = (netAmounts[user2] || 0) + balances[pairKey];
    } else if (user2 === fromUserId) {
      netAmounts[user1] = (netAmounts[user1] || 0) + balances[pairKey];
    }
  }

  // Get the amount current user owes to toUser (should be negative netAmount)
  const owedAmount =
    netAmounts[toUserId] < 0 ? Math.abs(netAmounts[toUserId]) : 0;

  res.render("user/pay-form", {
    pageTitle: "Pay Expense",
    isLoggedIn: req.session.isLoggedIn,
    user: req.session.user,
    groupId,
    toUser,
    owedAmount,
  });
};

exports.submitPaymentRequest = async (req, res) => {
  try {
    const { groupId, toUserId } = req.params;
    const fromUserId = req.session.user._id.toString();
    const { amount, mode } = req.body;

    // Check if group session is active
    const group = await Group.findById(groupId);
    if (group.status === "active") {
      req.session.message = {
        type: "error",
        text: 'Cannot make payments while group session is active. Wait for the session to be marked as "Ready to Settle".',
      };
      return res.redirect(`/user/groups/${groupId}/you-owe`);
    }

    const paymentRequest = new PaymentRequest({
      group: groupId,
      fromUser: fromUserId,
      toUser: toUserId,
      amount: Number(amount),
      mode,
      status: "pending",
    });

    await paymentRequest.save();
    res.redirect(`/user/groups/${groupId}/you-owe`);
  } catch (err) {
    console.error(err);
    res.redirect(`/user/groups/${req.params.groupId}/you-owe`);
  }
};

exports.listYouAreOwed = async (req, res) => {
  try {
    const user = req.user.username; // Adjust according to your auth
    const youAreOwedList = await Transaction.find({ receiver: user }).lean();
    res.render("you-are-owed", { youAreOwedList });
  } catch (error) {
    console.error(error);
    res.status(500).send("Server Error");
  }
};

exports.approvePending = async (req, res) => {
  try {
    const { id } = req.body;
    const paymentRequest = await PaymentRequest.findById(id);

    if (!paymentRequest || paymentRequest.status !== "pending") {
      return res.status(400).send("Invalid payment request or not pending");
    }

    paymentRequest.status = "paid";
    await paymentRequest.save();

    // Redirect back to the you-are-owed page for the appropriate group
    res.redirect(`/user/groups/${paymentRequest.group}/you-are-owed`);
  } catch (error) {
    console.error(error);
    res.status(500).send("Server Error");
  }
};

// Disapprove Pending
exports.disapprovePending = async (req, res) => {
  try {
    const { id } = req.body;
    const paymentRequest = await PaymentRequest.findById(id);

    if (!paymentRequest || paymentRequest.status !== "pending") {
      return res.status(400).send("Invalid payment request or not pending");
    }

    // Set status to 'not received' to indicate disapproval
    paymentRequest.status = "not received";
    await paymentRequest.save();

    res.redirect(`/user/groups/${paymentRequest.group}/you-are-owed`);
  } catch (error) {
    console.error(error);
    res.status(500).send("Server Error");
  }
};

// Toggle Group Status (Active <-> Ready to Settle)
exports.toggleGroupStatus = async (req, res) => {
  try {
    const groupId = req.params.groupId;
    const currentUserId = req.session.user._id.toString();

    const group = await Group.findById(groupId);

    if (!group) {
      return res.status(404).send("Group not found");
    }

    // Only group creator can change status
    if (group.createdBy.toString() !== currentUserId) {
      return res.status(403).send("Only group creator can change group status");
    }

    // Toggle status
    group.status = group.status === "active" ? "ready_to_settle" : "active";
    await group.save();

    res.redirect(`/user/groups/${groupId}`);
  } catch (error) {
    console.error(error);
    res.status(500).send("Server Error");
  }
};

// Profile management functions
const showEditProfile = async (req, res) => {
  if (!req.session.user || !req.session.isLoggedIn) {
    return res.redirect("/auth/login");
  }

  try {
    // Get fresh user data from database
    const user = await User.findById(req.session.user._id);
    if (!user) {
      return res.redirect("/auth/login");
    }

    res.render("user/edit-profile", {
      pageTitle: "Edit Profile",
      user: user,
      successMessage: req.query.success
        ? "Profile updated successfully!"
        : null,
      errorMessage: req.query.error || null,
    });
  } catch (error) {
    console.error("Error showing edit profile:", error);
    res.status(500).send("Server Error");
  }
};

exports.showEditProfile = showEditProfile;

const updateProfile = async (req, res) => {
  if (!req.session.user || !req.session.isLoggedIn) {
    return res.redirect("/auth/login");
  }

  try {
    const { firstName, lastName, email, phone } = req.body;

    // Validate required fields
    if (!firstName || !lastName || !email) {
      return res.redirect(
        "/user/profile?error=" +
          encodeURIComponent("First name, last name, and email are required")
      );
    }

    // Check if email is already taken by another user
    const existingUser = await User.findOne({
      email: email,
      _id: { $ne: req.session.user._id },
    });

    if (existingUser) {
      return res.redirect(
        "/user/profile?error=" + encodeURIComponent("Email is already taken")
      );
    }

    // Find the user to update
    const user = await User.findById(req.session.user._id);
    if (!user) {
      return res.redirect("/auth/login");
    }

    // Update user fields
    user.firstName = firstName.trim();
    user.lastName = lastName.trim();
    user.email = email.trim().toLowerCase();
    user.phone = phone ? phone.trim() : user.phone;

    // Handle profile picture upload (req.file provided by S3 multer middleware)
    if (req.file) {
      // If previous image was on S3, attempt to delete it using stored key when present
      if (user.profilePicKey && bucketName) {
        try {
          const Key = user.profilePicKey;
          try {
            await s3.send(new DeleteObjectCommand({ Bucket: bucketName, Key }));
          } catch (e) {
            console.warn("S3 delete failed:", e.message || e);
          }
        } catch (e) {
          console.warn(
            "Error while removing previous profile image by key:",
            e.message || e
          );
        }
      } else if (user.profilePicUrl && typeof user.profilePicUrl === "string") {
        // Fallback: try to detect S3-hosted URL and extract object key
        try {
          const s3KeyMatch = user.profilePicUrl.match(/profile-images\/.+/);
          if (s3KeyMatch && bucketName) {
            const Key = s3KeyMatch[0];
            try {
              await s3.send(
                new DeleteObjectCommand({ Bucket: bucketName, Key })
              );
            } catch (e) {
              console.warn("S3 delete failed:", e.message || e);
            }
          } else {
            // Fallback: if stored as local path, remove local file
            const oldImagePath = path.join(
              __dirname,
              "..",
              "public",
              user.profilePicUrl
            );
            if (fs.existsSync(oldImagePath)) {
              fs.unlinkSync(oldImagePath);
            }
          }
        } catch (e) {
          console.warn(
            "Error while removing previous profile image:",
            e.message || e
          );
        }
      }

      // Set new profile picture URL — multer-s3 exposes `location`
      user.profilePicUrl =
        req.file.location ||
        req.file.path ||
        `/uploads/profiles/${req.file.filename}`;

      // store S3 object key when multer-s3 provides it (preferred)
      user.profilePicKey = req.file.key || null;

      // If no explicit key, try to extract from location for backward compatibility
      if (!user.profilePicKey && user.profilePicUrl) {
        const m = user.profilePicUrl.match(/profile-images\/.+/);
        if (m) user.profilePicKey = m[0];
      }
    }

    // Save updated user
    await user.save();

    // Update session data
    req.session.user = user;

    res.redirect("/user/profile?success=1");
  } catch (error) {
    console.error("Error updating profile:", error);
    res.redirect(
      "/user/profile?error=" + encodeURIComponent("Failed to update profile")
    );
  }
};

exports.updateProfile = updateProfile;

const removeProfilePicture = async (req, res) => {
  if (!req.session.user || !req.session.isLoggedIn) {
    return res.redirect("/auth/login");
  }

  try {
    const user = await User.findById(req.session.user._id);
    if (!user) {
      return res.redirect("/auth/login");
    }

    if (user.profilePicUrl || user.profilePicKey) {
      // prefer stored key for deletion
      try {
        if (user.profilePicKey && bucketName) {
          const Key = user.profilePicKey;
          try {
            await s3.send(new DeleteObjectCommand({ Bucket: bucketName, Key }));
          } catch (e) {
            console.warn("S3 delete failed:", e.message || e);
          }
        } else if (user.profilePicUrl) {
          // fallback to detect S3-hosted URL and extract object key
          const s3KeyMatch = user.profilePicUrl.match(/profile-images\/.+/);
          if (s3KeyMatch && bucketName) {
            const Key = s3KeyMatch[0];
            try {
              await s3.send(
                new DeleteObjectCommand({ Bucket: bucketName, Key })
              );
            } catch (e) {
              console.warn("S3 delete failed:", e.message || e);
            }
          } else {
            // fallback to local file deletion
            const imagePath = path.join(
              __dirname,
              "..",
              "public",
              user.profilePicUrl
            );
            if (fs.existsSync(imagePath)) {
              fs.unlinkSync(imagePath);
            }
          }
        }
      } catch (e) {
        console.warn("Error deleting previous profile image:", e.message || e);
      }

      user.profilePicUrl = null;
      user.profilePicKey = null;
      await user.save();
      req.session.user = user;
    }

    res.redirect("/user/profile?success=1");
  } catch (error) {
    console.error("Error removing profile picture:", error);
    res.redirect(
      "/user/profile?error=" +
        encodeURIComponent("Failed to remove profile picture")
    );
  }
};

exports.removeProfilePicture = removeProfilePicture;

exports.uploadProfilePicture = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).send("No file uploaded");
    }

    const imageUrl = req.file.location;

    const update = { profilePicUrl: imageUrl };
    if (req.file.key) update.profilePicKey = req.file.key;
    else {
      const m = imageUrl && imageUrl.match(/profile-images\/.+/);
      if (m) update.profilePicKey = m[0];
    }

    await User.findByIdAndUpdate(req.session.user._id, update);

    // Update session copy
    req.session.user.profilePicUrl = update.profilePicUrl;
    req.session.user.profilePicKey = update.profilePicKey || null;

    res.redirect("/user/profile?success=1");
  } catch (error) {
    console.error("Error uploading profile picture:", error);
    res.redirect("/user/profile?error=UploadFailed");
  }
};

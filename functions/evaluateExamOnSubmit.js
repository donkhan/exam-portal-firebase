
/* eslint-disable */
const { onDocumentUpdated } = require("firebase-functions/v2/firestore");
const admin = require("firebase-admin");

const db = admin.firestore();

exports.evaluateExamOnSubmit = onDocumentUpdated(
  "exams/{examId}",
  async (event) => {
    const before = event.data.before.data();
    const after = event.data.after.data();

    if (!before || !after) return;

    // Evaluate only when submitted changes from false to true.
    if (before.submitted !== false || after.submitted !== true) {
      return;
    }

    const attemptRef = event.data.after.ref;
    const attemptId = event.params.examId;

    // Claim the attempt to prevent duplicate evaluation.
    const claimed = await db.runTransaction(async (transaction) => {
      const attemptSnap = await transaction.get(attemptRef);

      if (!attemptSnap.exists) return false;

      const attempt = attemptSnap.data();

      if (attempt.status === "EVALUATED" ||
          attempt.status === "EVALUATING") {
        return false;
      }

      if (attempt.submitted !== true) return false;

      transaction.update(attemptRef, {
        status: "EVALUATING",
      });

      return true;
    });

    if (!claimed) {
      console.log("Evaluation skipped:", attemptId);
      return;
    }

    console.log("Evaluation started:", attemptId);

    try {
      const {
        answers,
        questions,
        course_id: courseId,
      } = after;

      if (!answers || !questions || !courseId) {
        throw new Error("Missing answers, questions or course_id");
      }

      // Retrieve authoritative question documents.
      const qSnap = await db
        .collection("questions")
        .where("course_id", "==", courseId)
        .get();

      const questionMap = {};

      qSnap.docs.forEach((doc) => {
        questionMap[doc.id] = doc.data();
      });

      let score = 0;
      let maxScore = 0;
      let correct = 0;
      let wrong = 0;
      let unanswered = 0;

      const questionResults = [];

      questions.forEach((q, index) => {
        const studentAnswer = answers[index];

        // Use trusted question data, not the student's snapshot.
        const trustedQuestion = questionMap[q.id];

        if (!trustedQuestion) {
          questionResults.push({
            question_id: q.id,
            is_correct: null,
            marks_awarded: 0,
            correct_answer: null,
            evaluated: false,
          });
          return;
        }

        const correctAnswer = trustedQuestion.correct_answer;
        const marks = trustedQuestion.marks ?? 1;
        const questionType = trustedQuestion.question_type;

        const hasCorrectAnswer =
          correctAnswer !== undefined &&
          correctAnswer !== null &&
          !(Array.isArray(correctAnswer) && correctAnswer.length === 0) &&
          String(correctAnswer).trim() !== "";

        if (!hasCorrectAnswer) {
          questionResults.push({
            question_id: q.id,
            is_correct: null,
            marks_awarded: 0,
            correct_answer: null,
            evaluated: false,
          });
          return;
        }

        maxScore += marks;

        let isCorrect = false;
        let isEvaluated = true;

        if (studentAnswer === undefined) {
          unanswered++;
        } else if (questionType === "MCQ") {
          if (
            Array.isArray(studentAnswer) &&
            Array.isArray(correctAnswer) &&
            correctAnswer.includes(studentAnswer[0])
          ) {
            isCorrect = true;
          }
        } else if (questionType === "MSQ") {
          const c = new Set(correctAnswer);
          const s = new Set(studentAnswer || []);

          if (c.size === s.size && [...c].every((x) => s.has(x))) {
            isCorrect = true;
          }
        } else if (questionType === "FILL_BLANK") {
          if (
            String(studentAnswer).trim().toLowerCase() ===
            String(correctAnswer).trim().toLowerCase()
          ) {
            isCorrect = true;
          }
        } else {
          isEvaluated = false;
          maxScore -= marks;
        }

        if (isEvaluated) {
          if (isCorrect) {
            score += marks;
            correct++;
          } else if (studentAnswer !== undefined) {
            wrong++;
          }
        }

        questionResults.push({
          question_id: q.id,
          is_correct: isEvaluated ? isCorrect : null,
          marks_awarded: isEvaluated && isCorrect ? marks : 0,
          correct_answer: correctAnswer,
          evaluated: isEvaluated,
        });
      });

      await attemptRef.update({
        status: "EVALUATED",
        score,
        max_score: maxScore,
        evaluated_at: Date.now(),
        result_summary: {
          correct,
          wrong,
          unanswered,
        },
        question_results: questionResults,
      });

      console.log("Evaluation completed:", attemptId);

    } catch (error) {
      console.error("Evaluation failed:", attemptId, error);

      await attemptRef.update({
        status: "EVALUATION_FAILED",
        evaluation_error: error.message,
      });

      throw error;
    }
  }
);
